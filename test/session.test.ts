// Settings and the store in a new temporary folder, however the test is run: never the person's own.
import "./isolate.ts";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, getCurrentTools, type JsonObject } from "@earendil-works/pi-ai";
import { readConfig } from "../src/config.ts";
import { Understanding } from "../src/graph.ts";
import { Ledger, type LedgerEvent } from "../src/ledger.ts";
import { createRuntime } from "../src/models.ts";
import { today } from "../src/guide.ts";
import { createSession, openWorkspace, type SessionEvent, type Workspace } from "../src/session.ts";
import { type Ref, refKey } from "../src/units.ts";
import { accept, at, calls, articleWorkspace, env, fauxSession, offer, passage, temp, where } from "./faux.ts";

async function open(o: Parameters<typeof fauxSession>[0] = {}) {
	const made = await fauxSession(o);
	const { workspace, session } = made;
	const events: SessionEvent[] = [];
	session.subscribe((e) => events.push(e));
	const ref = (p: ReturnType<typeof at>) => (workspace.catalog.snap({ file: p.file, startLine: p.start_line, endLine: p.end_line }) as { ref: Ref }).ref;
	const refs = { series: ref(series), voltageLaw: ref(voltageLaw), ohm: ref(ohm) };
	return { ...made, events, refs };
}

const series = passage("series.md", "In a series circuit, the current that flows through each");
const voltageLaw = passage("kirchhoff.md", "Kirchhoff's second law");
const ohm = passage("ohm.md", "**Ohm's law** states that");
const offerSeries = calls(...offer({ paths: [{ ...series, needs: [voltageLaw] }, voltageLaw, ohm] }));
const overloaded = () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 overloaded" });

/** The record's kinds after the header, without the source and unit lines pointing writes. */
const kinds = (w: Workspace) => w.ledger.events.slice(1).flatMap((e) => (e.kind === "source" || e.kind === "unit" ? [] : [e.kind]));
const keys = (items: { ref: Ref }[]) => items.map((p) => refKey(p.ref));
const last = <K extends LedgerEvent["kind"]>(w: Workspace, kind: K) => w.ledger.events.findLast((e): e is Extract<LedgerEvent, { kind: K }> => e.kind === kind)!;

test("ask records the query, the map with its usage and model, and what is offered; reading opens what needed it", async () => {
	const { workspace, session, events, refs, faux } = await open();
	faux.setResponses([calls(["read", { path: "kirchhoff.md" }]), offerSeries]);

	const asked = await session.search("Why do series resistors add?");
	assert.equal(asked.run?.outcome.kind, "done");
	assert.deepEqual(asked.run?.tools, ["read", "assume_reader", "offer_paths", "offer_paths"]);
	assert.equal(asked.run?.usage.calls, 2);
	assert.deepEqual(kinds(workspace), ["query", "mapped", "offered"]);
	const mapped = last(workspace, "mapped");
	assert.equal(mapped.query, asked.queryId);
	assert.deepEqual([mapped.model, mapped.thinking, mapped.usage?.calls], ["faux/m", "medium", 2]);
	assert.deepEqual(keys(asked.paths).sort(), [refKey(refs.voltageLaw), refKey(refs.ohm)].sort());
	assert.deepEqual(last(workspace, "offered").paths.map(refKey), keys(asked.paths));
	assert.equal(workspace.ledger.currentQuery()?.id, asked.queryId);
	assert.deepEqual(
		events.map((e) => (e.type === "recorded" ? e.event.kind : e.type)).filter((k) => k !== "source" && k !== "unit"),
		["query", "task_start", "tool", "tool_end", "tool", "tool_end", "tool", "tool_end", "tool", "tool_end", "mapped", "offered", "task_end"],
	);
	assert.deepEqual(session.usage().calls, 2);

	const after = session.read(refs.voltageLaw);
	assert.deepEqual(kinds(workspace).slice(-2), ["read", "offered"]);
	assert.ok(keys(after).includes(refKey(refs.series)));
	assert.ok(!keys(after).includes(refKey(refs.voltageLaw)));

	// Every append is told, from any path.
	assert.equal(events.filter((e) => e.type === "recorded").length, workspace.ledger.events.length - 1);
	await session.dispose();
});

test("a note is recorded and judged; what it contradicts or leaves out is offered first until read", async () => {
	const { workspace, session, refs, faux } = await open();
	let prompt = "";
	faux.setResponses([
		calls(...offer({ paths: [voltageLaw] })),
		(context) => {
			prompt = JSON.stringify(context.messages);
			return calls(["judge_claim", { supports: [], contradicts: [series], missing: [ohm] }]);
		},
	]);
	await session.search("Why do series resistors add?");
	const noted = await session.note("Series resistors share the voltage equally.", { approve: accept });
	assert.match(prompt, /while searching for: Why do series resistors add\?/);
	assert.equal(noted.run?.outcome.kind, "done");
	assert.deepEqual(kinds(workspace).slice(-4), ["note", "judged", "verdict", "offered"]);
	const judged = last(workspace, "judged");
	assert.equal(judged.note, noted.noteId);
	assert.equal(judged.model, "faux/m");
	assert.deepEqual(keys(noted.paths.slice(0, 2)), [refKey(refs.series), refKey(refs.ohm)]);
	assert.deepEqual(noted.paths.map((p) => p.first), [true, true, false]);

	const after = session.read(refs.series);
	assert.deepEqual(
		after.filter((p) => p.first).map((p) => refKey(p.ref)),
		[refKey(refs.ohm)],
	);
	await session.dispose();
});

test("a note on a passage names it and is checked there first; only kept passages count, and a verdict can be changed later", async () => {
	const { workspace, session, refs, faux } = await open();
	let prompt = "";
	faux.setResponses([
		calls(...offer({ paths: [voltageLaw] })),
		(context) => {
			prompt = JSON.stringify(context.messages);
			return calls(["judge_claim", { supports: [voltageLaw], contradicts: [series], missing: [] }]);
		},
	]);
	await session.search("Why do series resistors add?");
	// The person says they know the voltage law, and rejects what the guide says their note gets wrong.
	const noted = await session.note("I know this: the voltages around a loop add to zero.", { approve: async () => [refs.series], about: refs.voltageLaw });
	assert.match(prompt, /They wrote it on this passage, which they may be saying they already know/);
	assert.deepEqual(last(workspace, "note").about, refs.voltageLaw);
	assert.deepEqual(last(workspace, "verdict").rejects, [refs.series]);
	const u = workspace.understanding;
	assert.equal(u.state(refs.voltageLaw), "understood");
	assert.equal(u.state(refs.series), "new");
	assert.ok(!noted.paths.some((p) => p.first));

	const told = workspace.ledger.forGuide(workspace.catalog);
	assert.ok(told.includes(`wrote in their own words, on ${where(voltageLaw)}: I know this`));
	assert.ok(told.includes(`they reject ${where(series)} and accept the rest`));
	const [item] = session.judgements();
	assert.deepEqual([item.note, item.rejects], ["I know this: the voltages around a loop add to zero.", [refs.series]]);
	// Taken back: all of it is kept now, so the contradiction counts and is offered first.
	session.revise(item.id, []);
	assert.equal(u.state(refs.series), "contradicted");
	assert.deepEqual(session.judgements()[0].rejects, []);
	assert.throws(() => session.revise("nothing", []), /no such judgement/);
	await session.dispose();
});

test("the same query typed again in a folder keeps its id; in another folder it is another query; nothing typed is refused", async () => {
	const { workspace, session, faux } = await open();
	const asked: string[] = [];
	let prompt = "";
	const answer = (context: { messages: unknown[] }) => {
		prompt = JSON.stringify(context.messages);
		asked.push(/The person typed: ([^\\]*)\\n/.exec(prompt)?.[1] ?? "");
		return fauxAssistantMessage("nothing");
	};
	faux.setResponses([answer, answer, answer]);
	await assert.rejects(session.search("  "), /nothing to search for/);
	const first = await session.search("what is a volt?");
	// The guide is told today's date, so it can find "this week" in the sources.
	assert.match(prompt, new RegExp(`Today is ${today()}\\.`));
	assert.equal(first.run?.outcome.kind, "none");
	const other = await session.search("what is an ohm?");
	assert.notEqual(other.queryId, first.queryId);
	// Typed again, differently spaced and cased: the same query, and the current one again.
	const again = await session.search("What is  a volt?");
	assert.equal(again.queryId, first.queryId);
	assert.equal(workspace.ledger.currentQuery()?.id, first.queryId);
	assert.deepEqual(asked, ["what is a volt?", "what is an ohm?", "What is  a volt?"]);
	assert.deepEqual(kinds(workspace), ["query", "mapped", "offered", "query", "mapped", "offered", "query", "mapped", "offered"]);
	await session.dispose();

	// The same words in another folder, with the same record, are a query of that folder.
	const elsewhere = await articleWorkspace(temp("root"), workspace.data);
	const id = elsewhere.ledger.recordQuery("what is a volt?");
	assert.notEqual(id, first.queryId);
	assert.equal(new Ledger(workspace.data, workspace.ledger.folder).currentQuery()?.id, first.queryId);
});

test("a folder opened again continues its latest query; its history is kept per query, and an earlier one is taken up again", async () => {
	const { workspace, session, faux } = await open();
	faux.setResponses([offerSeries, calls(...offer({ paths: [ohm] }))]);
	const first = await session.search("Why do series resistors add?");
	session.read(first.paths[0].ref);
	const second = await session.search("What is Ohm's law?");
	await session.dispose();

	const reopened = await openWorkspace({ root: workspace.root, data: workspace.data });
	assert.equal(reopened.ledger.currentQuery()?.id, second.queryId);
	const { session: again } = await fauxSession({ workspace: reopened });
	assert.deepEqual(keys(again.offer()), keys(second.paths));
	const history = reopened.ledger.history();
	assert.deepEqual(history.map((v) => v.query.text), ["Why do series resistors add?", "What is Ohm's law?"]);
	assert.deepEqual(history.map((v) => v.entries.map((e) => e.kind)), [["read"], []]);

	assert.ok(again.resume(first.queryId).length > 0);
	assert.equal(reopened.ledger.currentQuery()?.id, first.queryId);
	// Taken up again, it moves to the end of the history.
	assert.deepEqual(reopened.ledger.history().map((v) => v.query.text), ["What is Ohm's law?", "Why do series resistors add?"]);
	await again.dispose();
});

test("failures are recorded and told, a cancel is not, and the understanding ignores both", async () => {
	const { workspace, session, events, faux } = await open({ faux: { tokensPerSecond: 20 } });
	const quota = fauxAssistantMessage("", { stopReason: "error", errorMessage: "402 insufficient credit: billing" });
	const full = fauxAssistantMessage("", { stopReason: "error", errorMessage: "prompt is too long: 250000 tokens > 200000 maximum" });
	faux.setResponses([quota, full, fauxAssistantMessage("word ".repeat(400))]);
	const mapped = await session.search("what is a volt?");
	assert.deepEqual(mapped.run?.outcome, { kind: "failed", error: "402 insufficient credit: billing", provider: true, overflow: false });
	assert.deepEqual(mapped.paths, []);
	const judged = await session.note("a volt is a joule per coulomb", { approve: accept });
	assert.deepEqual(judged.run?.outcome.kind === "failed" && [judged.run.outcome.overflow, judged.run.outcome.error], [true, "context full: try a model with a larger context window"]);
	const cancelled = session.search("what is a volt?");
	setTimeout(() => session.abort(), 50);
	assert.equal((await cancelled).run?.outcome.kind, "cancelled");
	assert.equal(events.filter((e) => e.type === "task_end" && e.error).length, 2);

	const again = new Ledger(workspace.data);
	const failed = again.events.flatMap((e) => (e.kind === "failed" ? [{ task: e.task, provider: e.provider, model: e.model }] : []));
	assert.deepEqual(failed, [
		{ task: "map", provider: true, model: "faux/m" },
		{ task: "judge", provider: true, model: "faux/m" },
	]);
	assert.ok(!again.events.some((e) => e.kind === "offered" || e.kind === "mapped" || e.kind === "judged"));
	assert.deepEqual(Understanding.fromLedger(again.events).counts(), workspace.understanding.counts());
	assert.doesNotMatch(again.forGuide(workspace.catalog), /402|too long/);
	await session.dispose();
});

test("without a model the task fails at once and nothing is asked", async () => {
	const settings = temp("settings");
	const runtime = await createRuntime({ dir: settings, providers: [], authContext: env() });
	const root = temp("root");
	writeFileSync(join(root, "v.md"), "# Voltage\n\nOne volt is one joule per coulomb.\n");
	const workspace = await openWorkspace({ root, data: temp("data") });
	const session = createSession({ workspace, runtime, configDir: settings });
	assert.equal(session.choice("map"), undefined);
	const { run } = await session.search("what is a volt?");
	assert.deepEqual(run?.outcome, { kind: "failed", error: "no model: /login", provider: false, overflow: false });
	assert.equal(run?.usage.calls, 0);
	assert.deepEqual(last(workspace, "failed").provider, false);
	// A model named for the run that does not exist stops it at the start.
	assert.throws(() => createSession({ workspace, runtime, configDir: settings, overrides: { model: "nope/zzz" } }), /not found/);
	await session.dispose();
});

test("a model whose provider is not signed in is passed over when saved, and fails with a /login hint when named", async () => {
	const settings = temp("settings");
	writeFileSync(join(settings, "config.json"), JSON.stringify({ defaultModel: "openai/gpt-6.1-sol" }));
	const runtime = await createRuntime({ dir: settings, authContext: env() });
	const root = temp("root");
	writeFileSync(join(root, "v.md"), "# Voltage\n\nOne volt is one joule per coulomb.\n");
	const workspace = await openWorkspace({ root, data: temp("data") });
	const saved = createSession({ workspace, runtime, configDir: settings });
	assert.equal(saved.choice("map"), undefined);
	assert.equal((await saved.search("what is a volt?")).run?.outcome.kind, "failed");
	assert.equal(last(workspace, "failed").error, "no model: /login");
	await saved.dispose();
	const named = createSession({ workspace, runtime, configDir: settings, overrides: { model: "openai/gpt-6.1-sol" } });
	const events: SessionEvent[] = [];
	named.subscribe((e) => events.push(e));
	const { run } = await named.search("what is a volt?");
	const error = "openai/gpt-6.1-sol: not signed in to openai (/login)";
	assert.deepEqual(run?.outcome, { kind: "failed", error, provider: false, overflow: false });
	assert.equal(run?.usage.calls, 0);
	assert.ok(!events.some((e) => e.type === "task_start"));
	await named.dispose();
});

test("one task at a time, also while waiting to retry", async () => {
	const { session, faux } = await open({ guide: { policy: { retry: { enabled: true, maxRetries: 1, baseDelayMs: 60_000 } } } });
	faux.setResponses([overloaded()]);
	const waiting = new Promise<void>((resolve) => session.subscribe((e) => e.type === "retry" && resolve()));
	const first = session.search("what is a volt?");
	assert.equal(session.busy, "map");
	await waiting;
	assert.equal(session.busy, "map");
	await assert.rejects(session.search("what is an ohm?"), /the guide is working/);
	await assert.rejects(session.note("a note", { approve: accept }), /the guide is working/);
	session.abort();
	assert.equal((await first).run?.outcome.kind, "cancelled");
	assert.equal(session.busy, undefined);
	await session.dispose();
});

test("recordMap writes a map without asking the guide", async () => {
	const { workspace, session, refs, faux } = await open();
	const { paths } = session.recordMap("what is a volt?", { paths: [refs.voltageLaw], needs: [], restates: [] });
	assert.deepEqual(keys(paths), [refKey(refs.voltageLaw)]);
	assert.deepEqual(kinds(workspace), ["query", "mapped", "offered"]);
	assert.equal(faux.state.callCount, 0);
	assert.equal(session.usage().calls, 0);
	await session.dispose();
});

test("outside additions: any number a task's own searches returned, each recorded with its query; the person's with none", async () => {
	const page = (n: string) => `<html><head><title>Page ${n}</title></head><body><article><h1>Ohm ${n}</h1>
		<p>For an ohmic component the voltage across it is proportional to the current through it. ${"More text here. ".repeat(30)}</p>
		</article></body></html>`;
	const server = createServer((req, res) => {
		res.setHeader("content-type", "text/html");
		res.end(page(req.url ?? ""));
	});
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	try {
		const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
		const urls = Array.from({ length: 8 }, (_, i) => `${base}/p${i + 1}.html`);
		const queries: string[] = [];
		const { workspace, session, faux } = await open({
			outside: true,
			search: async (query) => {
				queries.push(query);
				return urls.map((url) => ({ title: url, url, kind: "html" as const, provider: "wikipedia" as const }));
			},
		});
		const adds = (from: number, to: number) => urls.slice(from, to).map((url): [string, JsonObject] => ["add_outside", { url }]);
		faux.setResponses([
			calls(["search_outside", { query: "ohm's law" }], ...adds(0, 6), ...offer({ paths: [] })),
			// A note's task has not searched, so an address from the search before it is refused.
			calls(["add_outside", { url: urls[6] }], ["judge_claim", { supports: [], contradicts: [], missing: [] }]),
			calls(["search_outside", { query: "power" }], ...adds(6, 7), ...offer({ paths: [] })),
		]);
		const asked = await session.search("what is a volt?");
		assert.deepEqual(
			asked.added.map((a) => [a.url, a.provider]),
			urls.slice(0, 6).map((url) => [url, "wikipedia"]),
		);
		await session.note("a volt is a joule per coulomb", { approve: accept });
		const fetchedCount = () => workspace.ledger.events.filter((e) => e.kind === "fetched").length;
		assert.equal(fetchedCount(), 6);
		const other = await session.search("what is an ohm?");
		assert.deepEqual(other.added.map((a) => a.url), [urls[6]]);
		assert.deepEqual(queries, ["ohm's law", "power"]);

		const view = await session.add(`${base}/mine.html`);
		const fetched = workspace.ledger.events.flatMap((e) => (e.kind === "fetched" ? [[e.url, e.query, e.provider, Boolean(e.source)]] : []));
		assert.deepEqual(fetched, [
			...urls.slice(0, 6).map((url) => [url, "ohm's law", "wikipedia", true]),
			[urls[6], "power", "wikipedia", true],
			[`${base}/mine.html`, "", "person", true],
		]);
		assert.match(readFileSync(join(workspace.room.dir, view), "utf8"), /proportional to the current/);
		await session.dispose();
	} finally {
		server.close();
	}
});

test("limits in config.json bound the guide's map and budget; one that cannot be used stops omo", async () => {
	const settings = temp("limits");
	writeFileSync(join(settings, "config.json"), JSON.stringify({ limits: { passages: 1, needs: 2, toolCalls: 5 } }));
	const { session, faux } = await fauxSession({ configDir: settings });
	let prompt = "";
	type Paths = { maxItems?: number; items: { properties: { needs: { maxItems?: number } } } };
	let schema: Paths | undefined;
	const pathsOf = (context: Parameters<typeof getCurrentTools>[0]) =>
		(getCurrentTools(context).find((t) => t.name === "offer_paths")?.parameters as { properties: { paths: Paths } } | undefined)?.properties.paths;
	faux.setResponses([
		(context) => {
			prompt = JSON.stringify(context.messages);
			schema = pathsOf(context.messages);
			return calls(...offer({ paths: [voltageLaw] }));
		},
	]);
	await session.search("Why do series resistors add?");
	assert.match(prompt, /The person set these limits: List at most 1 passage in offer_paths\. Give each passage at most 2 needs\./);
	assert.equal(schema?.maxItems, 1);
	assert.equal(schema?.items.properties.needs.maxItems, 2);
	await session.dispose();

	// Without limits, nothing is said and nothing is bounded.
	const free = await fauxSession();
	free.faux.setResponses([
		(context) => {
			prompt = JSON.stringify(context.messages);
			schema = pathsOf(context.messages);
			return calls(...offer({ paths: [voltageLaw] }));
		},
	]);
	await free.session.search("Why do series resistors add?");
	assert.doesNotMatch(prompt, /limits/);
	assert.equal(schema?.maxItems, undefined);
	await free.session.dispose();

	for (const limits of [{ passages: 0 }, { needs: 2.5 }, { turns: "9" }, { passage: 3 }]) {
		writeFileSync(join(settings, "config.json"), JSON.stringify({ limits }));
		await assert.rejects(fauxSession({ configDir: settings }), /config\.json: limits\./);
	}
});

test("settings: outside follows config.json; a model or level picked is kept and replaces the run's own", async () => {
	const settings = temp("settings");
	writeFileSync(join(settings, "config.json"), JSON.stringify({ outside: true }));
	const { session, runtime, dir } = await fauxSession({ configDir: settings, outside: undefined, overrides: { model: "faux/m:high", models: { judge: "faux/m:low" } } });
	assert.equal(dir, settings);
	assert.equal(session.outside, true);
	const events: SessionEvent[] = [];
	session.subscribe((e) => events.push(e));
	session.setOutside(false);
	assert.equal(session.outside, false);
	assert.deepEqual([session.choice("map")?.thinking, session.choice("judge")?.thinking], ["high", "low"]);

	session.setThinking("map", "minimal");
	assert.deepEqual(readConfig(settings).thinking, { map: "minimal" });
	assert.deepEqual([session.choice("map")?.thinking, session.choice("judge")?.thinking], ["minimal", "low"]);
	session.setModel("all", runtime.model("faux", "m")!);
	assert.equal(readConfig(settings).defaultModel, "faux/m");
	assert.deepEqual(readConfig(settings).models, {});
	assert.deepEqual([session.choice("map")?.thinking, session.choice("judge")?.thinking], ["minimal", "medium"]);
	session.setThinking("all", "high");
	assert.deepEqual([readConfig(settings).defaultThinking, readConfig(settings).thinking], ["high", {}]);
	assert.deepEqual(
		events.map((e) => e.type === "settings" && e.what),
		["outside", "thinking", "model", "thinking"],
	);
	await session.dispose();
});

test("the guide's ls gives the day each source was last changed, to find a week in the sources", async () => {
	const { session, faux, workspace } = await open();
	let listed = "";
	faux.setResponses([
		calls(["ls", {}]),
		(context) => {
			listed = JSON.stringify(context.messages.at(-1));
			return calls(...offer({ paths: [] }));
		},
	]);
	await session.search("I'm behind on this week, give me a way in");
	const day = (file: string) => {
		const at = new Date(workspace.room.dated(file)!.at);
		return `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, "0")}-${String(at.getDate()).padStart(2, "0")}`;
	};
	assert.ok(listed.includes(`kirchhoff.md  (changed ${day("kirchhoff.md")})`));
	await session.dispose();
});
