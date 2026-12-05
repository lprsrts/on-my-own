// Settings and the store in a new temporary folder, however the test is run: never the person's own.
import "./isolate.ts";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Agent } from "@earendil-works/pi-agent-core";
import { type AuthContext, type AuthInteraction, createProvider } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { HOMEPAGE, IDENTITY, USER_AGENT } from "../src/identity.ts";
import { type ChatModel, createRuntime, defaultModel, resolveModel } from "../src/models.ts";

const folder = () => mkdtempSync(join(tmpdir(), "omo-models-"));
/** Keys from this object only: the real environment and files cannot leak in. */
const env = (vars: Record<string, string> = {}): AuthContext => ({ env: async (name) => vars[name], fileExists: async () => false });
const interaction: AuthInteraction = { prompt: async () => "", notify: () => {} };

const chat = (provider: string, id: string, baseUrl = "http://127.0.0.1:9/v1"): ChatModel => ({
	id,
	name: id,
	api: "openai-completions",
	provider,
	baseUrl,
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1000,
	maxTokens: 100,
});

/** A provider signed in to only through omo (a stored key), or also through a made-up variable when ambient. */
function stub(id: string, ids: string[], options: { ambient?: boolean; baseUrl?: string } = {}) {
	return createProvider({
		id,
		baseUrl: options.baseUrl ?? "http://127.0.0.1:9/v1",
		auth: {
			apiKey: {
				name: `${id} key`,
				login: async () => ({ type: "api_key", key: "k" }),
				resolve: async ({ credential }) => {
					if (credential?.key) return { auth: { apiKey: credential.key } };
					return options.ambient ? { auth: { apiKey: "env-key" }, source: "TEST_KEY" } : undefined;
				},
			},
		},
		models: ids.map((m) => chat(id, m, options.baseUrl)),
		api: openAICompletionsApi(),
	});
}

test("with no providers there are no models, and nothing is written", async () => {
	const dir = folder();
	const runtime = await createRuntime({ dir, providers: [], authContext: env() });
	assert.deepEqual([runtime.all(), runtime.available(), runtime.problems, runtime.providers()], [[], [], [], []]);
	assert.equal(defaultModel(runtime), undefined);
	assert.deepEqual(await runtime.listCredentials(), []);
	assert.deepEqual(readdirSync(dir), []);
});

test("a key in the environment signs in to its built-in provider, named by its variable", async () => {
	const runtime = await createRuntime({ dir: folder(), authContext: env({ OPENAI_API_KEY: "sk-test" }) });
	const status = runtime.status("openai");
	assert.equal(status?.type, "api_key");
	assert.match(status?.source ?? "", /OPENAI_API_KEY/);
	assert.equal(runtime.status("anthropic"), undefined);
	assert.ok(runtime.available().length > 0 && runtime.available().every((m) => m.provider === "openai"));
	assert.ok(runtime.all().some((m) => m.provider === "anthropic"));
	assert.equal(defaultModel(runtime)?.provider, "openai");
});

test("models.json adds providers with defaults, and names what it cannot use", async () => {
	const dir = folder();
	const provider = (models: object[], extra: object = {}) => ({ baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions", apiKey: "placeholder", models, ...extra });
	writeFileSync(
		join(dir, "models.json"),
		JSON.stringify({
			providers: {
				alpha: provider([{ id: "sage", reasoning: true }, { id: "plain" }]),
				beta: provider([{ id: "sage", reasoning: true, thinkingLevelMap: { xhigh: "xhigh" } }, { id: "only-beta" }], { apiKey: "BETA_KEY", name: "Beta" }),
				keyless: provider([{ id: "local", contextWindow: 4096, cost: { input: 1 } }], { apiKey: undefined, api: "anthropic-messages" }),
				openai: provider([{ id: "x" }]),
				empty: { baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions" },
				strange: provider([{ id: "x" }], { api: "carrier-pigeon" }),
				command: provider([{ id: "x" }], { apiKey: "!cat key" }),
			},
		}),
	);
	const runtime = await createRuntime({ dir, authContext: env({ BETA_KEY: "from-env" }) });
	assert.equal(runtime.problems.length, 4);
	assert.match(runtime.problems.join("\n"), /"openai".*overriding a built-in provider is not supported/);
	assert.match(runtime.problems.join("\n"), /"empty".*no models/);
	assert.match(runtime.problems.join("\n"), /"strange".*unknown api "carrier-pigeon"/);
	assert.match(runtime.problems.join("\n"), /"command".*not supported/);
	assert.equal(runtime.provider("openai")?.name, "OpenAI");

	assert.deepEqual(
		runtime.available().map((m) => `${m.provider}/${m.id}`),
		["alpha/sage", "alpha/plain", "beta/sage", "beta/only-beta", "keyless/local"],
	);
	assert.deepEqual(runtime.status("alpha"), { type: "api_key", source: "models.json" });
	assert.equal(runtime.provider("beta")?.name, "Beta");
	assert.equal((await runtime.models.getAuth("beta"))?.auth.apiKey, "from-env");
	assert.equal((await runtime.models.getAuth("alpha"))?.auth.apiKey, "placeholder");
	assert.deepEqual((await runtime.models.getAuth("keyless"))?.auth, {});

	const sage = runtime.model("beta", "sage");
	assert.deepEqual(sage?.thinkingLevelMap, { xhigh: "xhigh" });
	assert.equal(sage?.reasoning, true);
	const local = runtime.model("keyless", "local");
	assert.deepEqual(
		{ ...local },
		{
			id: "local",
			name: "local",
			api: "anthropic-messages",
			provider: "keyless",
			baseUrl: "http://127.0.0.1:9/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 4096,
			maxTokens: 16384,
		},
	);
});

test("a models.json that is not JSON is not used, with one line saying so", async () => {
	const dir = folder();
	writeFileSync(join(dir, "models.json"), "{ providers:");
	const runtime = await createRuntime({ dir, providers: [], authContext: env() });
	assert.equal(runtime.problems.length, 1);
	assert.match(runtime.problems[0], /models\.json is not valid JSON/);
	assert.deepEqual(runtime.all(), []);
});

test("resolveModel names a model as provider/id or by its id, with an optional thinking level", async () => {
	const runtime = await createRuntime({
		dir: folder(),
		authContext: env(),
		providers: [
			stub("one", ["shared", "solo", "x:free"]),
			stub("two", ["shared"]),
			stub("three", ["dup"]),
			stub("four", ["dup"], { ambient: true }),
			stub("five", ["dup"]),
			stub("vendor", ["a"]),
			stub("host", ["vendor/b"]),
		],
	});
	const name = (text: string) => {
		const { model, thinking } = resolveModel(text, runtime);
		return `${model.provider}/${model.id}${thinking ? `:${thinking}` : ""}`;
	};
	assert.equal(name("one/solo"), "one/solo");
	assert.equal(name("ONE/Solo"), "one/solo");
	assert.equal(name("solo"), "one/solo");
	assert.equal(name("one/solo:high"), "one/solo:high");
	assert.equal(name("solo:minimal"), "one/solo:minimal");
	assert.equal(name("one/x:free"), "one/x:free");
	assert.equal(name("x:free"), "one/x:free");
	assert.equal(name("dup"), "four/dup");
	assert.equal(name("vendor/b"), "host/vendor/b");
	assert.equal(name("two/shared:off"), "two/shared:off");

	const fails = (text: string, pattern: RegExp) =>
		assert.throws(
			() => resolveModel(text, runtime),
			(e: Error) => pattern.test(e.message) && /\/login/.test(e.message) && !e.message.includes("--"),
		);
	fails("shared", /^Model "shared" is ambiguous across providers: one\/shared, two\/shared\. None of them is signed in to\./);
	fails("one/nope", /^Model "nope" not found for provider "one"\./);
	fails("one/solo:bogus", /not found for provider "one"/);
	fails("nope", /^Model "nope" not found\. Name it as provider\/model-id; sign in to a provider with \/login\.$/);
	fails("nope:high", /^Model "nope" not found\./);

	await runtime.login("three", "api_key", interaction);
	fails("dup", /ambiguous across providers: five\/dup, four\/dup, three\/dup\. More than one of them is signed in to\./);
});

test("defaultModel takes a provider's preferred model, else the first available", () => {
	const preferred = chat("anthropic", "claude-opus-5-5");
	assert.equal(defaultModel({ available: () => [chat("x", "y"), preferred] }), preferred);
	const first = chat("x", "y");
	assert.equal(defaultModel({ available: () => [first, chat("anthropic", "other")] }), first);
	assert.equal(defaultModel({ available: () => [] }), undefined);
});

test("signing in stores the key in auth.json; signing out removes it", async () => {
	const dir = folder();
	const runtime = await createRuntime({ dir, authContext: env(), providers: [stub("one", ["m"])] });
	assert.equal(runtime.status("one"), undefined);
	assert.deepEqual(runtime.available(), []);
	await runtime.login("one", "api_key", interaction);
	assert.deepEqual(JSON.parse(readFileSync(join(dir, "auth.json"), "utf8")), { one: { type: "api_key", key: "k" } });
	assert.deepEqual(runtime.status("one"), { type: "api_key", source: "stored credential" });
	assert.deepEqual(runtime.available().map((m) => m.id), ["m"]);
	assert.deepEqual(await runtime.listCredentials(), [{ providerId: "one", type: "api_key" }]);
	await runtime.logout("one");
	assert.deepEqual(JSON.parse(readFileSync(join(dir, "auth.json"), "utf8")), {});
	assert.equal(runtime.status("one"), undefined);
	assert.deepEqual(runtime.available(), []);

	await runtime.setProvider(stub("two", ["n"], { ambient: true }));
	assert.deepEqual(runtime.status("two"), { type: "api_key", source: "TEST_KEY" });
	assert.deepEqual(runtime.available().map((m) => m.id), ["n"]);
});

/** A 127.0.0.1 server answering every chat request with "ok", keeping each request's headers. */
async function relay() {
	const seen: IncomingHttpHeaders[] = [];
	const server = createServer((request, response) => {
		seen.push(request.headers);
		request.resume();
		request.on("end", () => {
			response.writeHead(200, { "content-type": "text/event-stream" });
			const chunk = (choice: object, extra: object = {}) =>
				`data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, ...choice }], ...extra })}\n\n`;
			response.write(chunk({ delta: { role: "assistant", content: "ok" }, finish_reason: null }));
			response.write(chunk({ delta: {}, finish_reason: "stop" }, { usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
			response.end("data: [DONE]\n\n");
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	return { seen, baseUrl: `http://127.0.0.1:${port}/openrouter.ai/api/v1`, close: () => server.close() };
}

test("requests name on-my-own, credit it where the provider credits apps, and never name pi, given IDENTITY", async (t) => {
	const server = await relay();
	t.after(server.close);
	const runtime = await createRuntime({ dir: folder(), authContext: env(), providers: [stub("relay", ["m"], { ambient: true, baseUrl: server.baseUrl })] });
	const model = runtime.model("relay", "m");
	assert.ok(model);

	const reply = await runtime.models.streamSimple(model, { messages: [{ role: "user", content: "hi", timestamp: Date.now() }] }).result();
	assert.equal(reply.stopReason, "stop", reply.errorMessage);
	const agent = new Agent({ streamFn: runtime.streamFn, identity: IDENTITY, initialState: { model } });
	await agent.prompt("hi");
	assert.equal(agent.state.messages.at(-1)?.role, "assistant");
	assert.equal(server.seen.length, 2);
	for (const headers of server.seen) {
		assert.equal(headers["user-agent"], USER_AGENT);
		assert.equal(headers["http-referer"], HOMEPAGE);
		assert.equal(headers["x-openrouter-title"], "on-my-own");
		for (const [name, value] of Object.entries(headers)) assert.doesNotMatch(String(value), /\bpi\b|pi\.dev/i, name);
	}

	// Without IDENTITY the agent loop credits pi: every Agent must be given it.
	await new Agent({ streamFn: runtime.streamFn, initialState: { model } }).prompt("hi");
	assert.match(String(server.seen[2]["http-referer"]), /pi\.dev/);
});
