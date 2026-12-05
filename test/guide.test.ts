// Settings and the store in a new temporary folder, however the test is run: never the person's own.
import "./isolate.ts";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import {
	type AssistantMessage,
	fauxAssistantMessage,
	type FauxResponseStep,
	getCurrentTools,
	getOverflowPatterns,
	InMemoryCredentialStore,
	isContextOverflow,
	isRetryableAssistantError,
	type RegisterFauxProviderOptions,
} from "@earendil-works/pi-ai";
import { createGuide, type GuideEvent, type GuidePolicy } from "../src/guide.ts";
import type { Outside } from "../src/guide-tools.ts";
import { createRuntime } from "../src/models.ts";
import { accept, calls, articleWorkspace, env, fauxRuntime, fauxSession, offer, passage, shown, temp } from "./faux.ts";

async function setup(o: { policy?: Partial<GuidePolicy>; faux?: RegisterFauxProviderOptions } = {}) {
	const { runtime, faux } = await fauxRuntime(undefined, o.faux);
	const workspace = await articleWorkspace();
	const guide = createGuide({
		room: workspace.room.dir,
		streamFn: runtime.streamFn,
		catalog: workspace.catalog,
		understanding: workspace.understanding,
		sessionId: "test-session",
		policy: { retry: { enabled: true, maxRetries: 2, baseDelayMs: 1 }, ...o.policy },
	});
	const input = { model: runtime.model("faux", "m")!, thinking: "off" as const, record: "nothing yet", query: "Why do series resistors add?" };
	const events: GuideEvent[] = [];
	return { faux, workspace, guide, input, events, on: (e: GuideEvent) => events.push(e) };
}

const series = passage("series.md", "In a series circuit, the current that flows through each");
const voltageLaw = passage("kirchhoff.md", "Kirchhoff's second law");
const offerKirchhoff = calls(...offer({ paths: [voltageLaw] }));
const lastText = (messages: { role: string; content?: unknown }[]) => JSON.stringify(messages.at(-1));

test("a task that reads and offers ends done, with each tool told and the usage of both calls", async () => {
	const { faux, guide, input, events, on } = await setup();
	faux.setResponses([calls(["read", { path: "kirchhoff.md", offset: voltageLaw.start_line, limit: 1 }]), offerKirchhoff]);
	const run = await guide.map(input, on);
	assert.equal(run.outcome.kind, "done");
	assert.equal(run.outcome.kind === "done" && run.outcome.value.paths.length, 1);
	assert.deepEqual(run.tools, ["read", "assume_reader", "offer_paths", "offer_paths"]);
	// Each call is told with the sources it looks at, then whether it failed.
	assert.deepEqual(
		events.map((e) => (e.type === "tool" ? [e.type, e.name, e.where] : e.type === "tool_end" ? [e.type, e.error] : [e.type])),
		[
			["tool", "read", shown(voltageLaw)],
			["tool_end", false],
			["tool", "assume_reader", undefined],
			["tool_end", false],
			["tool", "offer_paths", "1 passage"],
			["tool_end", false],
			["tool", "offer_paths", "1 passage"],
			["tool_end", false],
		],
	);
	assert.equal(run.usage.calls, 2);
	assert.ok(run.usage.input > 0 && run.usage.output > 0);
	assert.deepEqual([run.model, run.thinking], ["faux/m", "off"]);
	assert.equal(guide.busy, undefined);
});

test("a refused call tells why: assumptions given flat, outside their lists, are refused and given again", async () => {
	const { faux, guide, input, events, on } = await setup();
	// As Claude wrote them in a live map: one assumption's fields where the lists of them belong.
	faux.setResponses([calls(["assume_reader", { what: "Voltmeter as an instrument name", evidence: "assumed" }]), offerKirchhoff]);
	const run = await guide.map(input, on);
	assert.equal(run.outcome.kind, "done");
	assert.deepEqual(run.tools, ["assume_reader", "assume_reader", "offer_paths", "offer_paths"]);
	const ends = events.filter((e) => e.type === "tool_end");
	assert.deepEqual(
		ends.map((e) => e.error),
		[true, false, false, false],
	);
	assert.match(ends[0].reason ?? "", /Validation failed for tool "assume_reader":\n {2}- knows: missing\n {2}- lacks: missing/);
	assert.ok(ends.slice(1).every((e) => e.reason === undefined));
});

test("assume_reader asks for strict tool use, so Claude's arguments are sampled to its schema", async () => {
	let body: { tools?: { name: string; strict?: boolean; input_schema: Record<string, unknown> }[] } = {};
	const server = createServer((req, res) => {
		let text = "";
		req.on("data", (chunk) => (text += chunk));
		req.on("end", () => {
			body = JSON.parse(text);
			res.writeHead(400, { "content-type": "application/json" });
			res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "seen" } }));
		});
	});
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	try {
		const runtime = await createRuntime({ dir: temp("settings"), authContext: env({ ANTHROPIC_API_KEY: "test-key" }), credentials: new InMemoryCredentialStore() });
		const claude = runtime.model("anthropic", "claude-opus-5-5");
		assert.ok(claude);
		const workspace = await articleWorkspace();
		const guide = createGuide({
			room: workspace.room.dir,
			streamFn: runtime.streamFn,
			catalog: workspace.catalog,
			understanding: workspace.understanding,
			sessionId: "test-session",
			policy: { retry: { enabled: false, maxRetries: 0, baseDelayMs: 1 } },
		});
		const model = { ...claude, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
		const run = await guide.map({ model, thinking: "off", record: "nothing yet", query: "Why do series resistors add?" });
		assert.equal(run.outcome.kind, "failed");
		const reader = body.tools?.find((t) => t.name === "assume_reader");
		assert.equal(reader?.strict, true);
		const item = { type: "object", properties: { what: { type: "string" }, evidence: { type: "string" } }, required: ["what", "evidence"], additionalProperties: false };
		const list = { type: "array", items: item };
		const shape = (schema: unknown): unknown => JSON.parse(JSON.stringify(schema, (key, value) => (key === "description" || key === "minLength" ? undefined : value)));
		assert.deepEqual(shape(reader?.input_schema), { type: "object", properties: { knows: list, lacks: list }, required: ["knows", "lacks"], additionalProperties: false });
	} finally {
		server.close();
	}
});

test("a reply in text only ends the task with no answer", async () => {
	const { faux, guide, input } = await setup();
	faux.setResponses([fauxAssistantMessage("Series resistors add because...")]);
	assert.deepEqual((await guide.map(input)).outcome, { kind: "none" });
});

test("offer_paths in one batch with search_map ends the task there, after the search marked what it showed", async () => {
	const { faux, session, workspace } = await fauxSession();
	const ref = (p: typeof series) => (workspace.catalog.snap({ file: p.file, startLine: p.start_line, endLine: p.end_line }) as { ref: readonly string[] }).ref;
	session.recordMap("How do series resistors work?", { paths: [ref(series), ref(voltageLaw)], needs: [{ passage: ref(series), needs: ref(voltageLaw) }], restates: [] });
	faux.setResponses([
		calls(["search_map", { query: "series resistors" }], ...offer({ paths: [{ ...series, needs: [voltageLaw] }] })),
		fauxAssistantMessage("never asked for"),
	]);
	const { run } = await session.search("Why do series resistors add?");
	assert.equal(run?.outcome.kind, "done");
	assert.deepEqual(run?.tools, ["search_map", "assume_reader", "offer_paths", "offer_paths"]);
	assert.equal(faux.getPendingResponseCount(), 1);
	const mapped = workspace.ledger.events.findLast((e) => e.kind === "mapped");
	assert.ok(mapped?.kind === "mapped");
	assert.deepEqual(mapped.needs.map((n) => n.seen), [true]);
	await session.dispose();
});

test("each task has its tools: judging has no offer_paths, and outside tools come only when outside search is on", async () => {
	const { faux, guide, input } = await setup();
	const seen: string[][] = [];
	const look: FauxResponseStep = (context) => {
		seen.push(getCurrentTools(context.messages).map((t) => t.name));
		return fauxAssistantMessage("done");
	};
	faux.setResponses([look, look, look]);
	await guide.map(input);
	await guide.judge({ ...input, note: "A note.", approve: accept });
	const outside: Outside = { search: async () => [], add: async () => "x.md", onAdded: () => {} };
	await guide.map({ ...input, outside });
	assert.deepEqual(seen, [
		["read", "grep", "find", "ls", "search_map", "assume_reader", "offer_paths"],
		["read", "grep", "find", "ls", "search_map", "judge_claim"],
		["read", "grep", "find", "ls", "search_map", "assume_reader", "offer_paths", "search_outside", "add_outside"],
	]);
});

test("a passing provider error is retried after a wait, and the failed attempt leaves the context", async () => {
	const { faux, guide, input, events, on } = await setup();
	const overloaded = fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 overloaded" });
	assert.ok(isRetryableAssistantError(overloaded));
	let context = "";
	faux.setResponses([
		overloaded,
		(c) => {
			context = JSON.stringify(c.messages);
			return offerKirchhoff;
		},
	]);
	const run = await guide.map(input, on);
	assert.equal(run.outcome.kind, "done");
	assert.deepEqual(
		events.filter((e) => e.type === "retry"),
		[{ type: "retry", task: "map", attempt: 1, max: 2, delayMs: 1, error: "503 overloaded" }],
	);
	assert.doesNotMatch(context, /503 overloaded/);
	assert.equal(run.usage.calls, 2);
});

test("a quota error fails at once; a full context fails as overflow; retries run out into a failure", async () => {
	const { faux, guide, input, events, on } = await setup();
	const quota = fauxAssistantMessage("", { stopReason: "error", errorMessage: "429 insufficient_quota: check your plan and billing details" });
	assert.ok(!isRetryableAssistantError(quota));
	faux.setResponses([quota]);
	assert.deepEqual((await guide.map(input, on)).outcome, { kind: "failed", error: quota.errorMessage, provider: true, overflow: false });

	const full = fauxAssistantMessage("", { stopReason: "error", errorMessage: "prompt is too long: 250000 tokens > 200000 maximum" });
	assert.ok(getOverflowPatterns().some((p) => p.test(full.errorMessage!)) && isContextOverflow(full as AssistantMessage));
	faux.setResponses([full]);
	assert.deepEqual((await guide.map(input, on)).outcome, { kind: "failed", error: full.errorMessage, provider: true, overflow: true });
	assert.equal(events.filter((e) => e.type === "retry").length, 0);

	const overloaded = fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 overloaded" });
	faux.setResponses([overloaded, overloaded, overloaded]);
	const run = await guide.map(input, on);
	assert.equal(run.outcome.kind, "failed");
	assert.equal(events.filter((e) => e.type === "retry").length, 2);
	assert.equal(faux.state.callCount, 5);
});

test("past the tool budget only the finishing tool runs; endless reading stops at the turn limit", async () => {
	const read = calls(["read", { path: "kirchhoff.md", limit: 1 }]);
	const { faux, guide, input, events, on } = await setup({ policy: { maxToolCalls: 2 } });
	let told = "";
	faux.setResponses([
		read,
		read,
		read,
		(c) => {
			told = lastText(c.messages);
			return offerKirchhoff;
		},
	]);
	const run = await guide.map(input, on);
	assert.match(told, /Tool budget used: call offer_paths now\./);
	assert.equal(run.outcome.kind, "done");
	// The guide's assumptions about the reader still run: a map cannot be finished without them.
	assert.deepEqual(run.tools, ["read", "read", "read", "assume_reader", "offer_paths", "offer_paths"]);
	assert.deepEqual(events.filter((e) => e.type === "tool_limit"), [{ type: "tool_limit", task: "map" }]);

	const capped = await setup({ policy: { maxTurns: 3 } });
	capped.faux.setResponses([read, read, read, read, read]);
	assert.deepEqual((await capped.guide.map(capped.input)).outcome, { kind: "none", stopped: "turn-limit" });
	assert.equal(capped.faux.state.callCount, 3);

	const limited = await setup({ policy: { maxToolCalls: 1, maxTurns: 3 } });
	limited.faux.setResponses([read, read, read]);
	assert.deepEqual((await limited.guide.map(limited.input)).outcome, { kind: "none", stopped: "turn-limit" });
	const budget = await setup({ policy: { maxToolCalls: 1 } });
	budget.faux.setResponses([read, read, fauxAssistantMessage("no")]);
	assert.deepEqual((await budget.guide.map(budget.input)).outcome, { kind: "none", stopped: "tool-limit" });

	// A call to a missing tool counts too.
	const missing = await setup({ policy: { maxToolCalls: 1 } });
	missing.faux.setResponses([calls(["judge_claim", {}]), read, fauxAssistantMessage("no")]);
	assert.deepEqual((await missing.guide.map(missing.input, missing.on)).outcome, { kind: "none", stopped: "tool-limit" });
	assert.equal(missing.events.filter((e) => e.type === "tool_limit").length, 1);
});

test("abort stops a reply mid-stream and a wait to retry; a second task while busy is refused", async () => {
	const { faux, guide, input } = await setup({ faux: { tokensPerSecond: 20 } });
	faux.setResponses([fauxAssistantMessage("word ".repeat(400))]);
	const running = guide.map(input);
	assert.equal(guide.busy, "map");
	await assert.rejects(guide.judge({ ...input, note: "n", approve: accept }), /the guide is working/);
	setTimeout(() => guide.abort(), 50);
	assert.deepEqual((await running).outcome, { kind: "cancelled" });

	const slow = await setup({ policy: { retry: { enabled: true, maxRetries: 3, baseDelayMs: 60_000 } } });
	slow.faux.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 overloaded" })]);
	const started = Date.now();
	const waiting = slow.guide.map(slow.input, (e) => {
		if (e.type === "retry") slow.guide.abort();
	});
	assert.deepEqual((await waiting).outcome, { kind: "cancelled" });
	assert.ok(Date.now() - started < 10_000);
});
