// Settings and the store in a new temporary folder, however the test is run: never the person's own.
import "./isolate.ts";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { type AuthInteraction, createProvider, type LoginOptions } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { readConfig } from "../src/config.ts";
import { createRuntime } from "../src/models.ts";
import { createSession, openWorkspace } from "../src/session.ts";
import { FakeTerminal } from "./fake-terminal.ts";
import { env } from "./faux.ts";

// An empty settings folder for this test, so no real sign-in is read, changed or removed.
process.env.OMO_DIR = mkdtempSync(join(tmpdir(), "omo-auth-settings-"));
// Another app's settings folder that does hold a sign-in. omo must not see it.
const piDir = mkdtempSync(join(tmpdir(), "omo-auth-pi-"));
const store = mkdtempSync(join(tmpdir(), "omo-auth-store-"));
writeFileSync(join(piDir, "auth.json"), JSON.stringify({ openrouter: { type: "api_key", key: "placeholder" } }));
process.env.PI_CODING_AGENT_DIR = piDir;

test("/login walks the method menu and provider list; /logout reports an empty store", async () => {
	const { startTui } = await import("../src/tui.ts");

	const root = mkdtempSync(join(tmpdir(), "omo-auth-"));
	const workspace = await openWorkspace({ root, data: store });
	const runtime = await createRuntime({ dir: process.env.OMO_DIR!, authContext: env() });
	const session = createSession({ workspace, runtime, configDir: process.env.OMO_DIR! });
	const terminal = new FakeTerminal();
	const { tui } = startTui({ screen: "inline", session, onQuit: () => {}, terminal });
	const screen = () => stripTerminalSequences(tui.render(100).join("\n"));
	const pause = () => new Promise((r) => setTimeout(r, 40));
	const enter = async (text: string) => {
		for (const ch of text) terminal.type(ch);
		terminal.type("\r");
		await pause();
	};

	await enter("/logout");
	assert.match(screen(), /no stored sign-ins/);

	// The first menu, then the providers for the chosen way of signing in; esc steps back one screen at a time.
	await enter("/login");
	let shown = screen();
	assert.match(shown, /Select authentication method:/);
	assert.match(shown, /Sign in with an account/);
	assert.match(shown, /Sign in with an API key/);
	terminal.type("\r"); // an account
	await pause();
	shown = screen();
	assert.match(shown, /Select provider to configure/);
	assert.match(shown, /Anthropic • not configured/);
	assert.match(shown, /GitHub Copilot/);
	assert.doesNotMatch(shown, /Amazon Bedrock/); // takes an API key only
	terminal.type("\x1b");
	await pause();
	assert.match(screen(), /Select authentication method:/);
	terminal.type("\x1b");
	await pause();
	assert.doesNotMatch(screen(), /Select authentication method/); // back at the prompt

	// A provider with both an account and an API key: the menu asks which, for that provider.
	await enter("/login anthropic");
	shown = screen();
	assert.match(shown, /Select authentication method for Anthropic:/);
	terminal.type("\x1b");
	await pause();

	// A partial name opens the provider list, narrowed. The test stops here: choosing would start a real sign-in.
	await enter("/login openr");
	shown = screen();
	assert.match(shown, /> openr/);
	assert.match(shown, /→ OpenRouter/); // the best match comes first
	terminal.type("\x1b");
	await pause();
	assert.match(screen(), /── query ─+/); // the prompt is back

	tui.stop();
	await session.dispose();
});

test("nothing is shared with another app's folder, and a sign-in names omo and gives omo's own device id", async () => {
	const settings = process.env.OMO_DIR!;
	const runtime = await createRuntime({ dir: settings, authContext: env() });
	assert.deepEqual(await runtime.listCredentials(), []);
	assert.equal(runtime.status("openrouter"), undefined);

	let given: LoginOptions | undefined;
	await runtime.setProvider(
		createProvider({
			id: "acme",
			name: "Acme",
			auth: {
				oauth: {
					name: "Acme account",
					login: async (_interaction, options) => {
						given = options;
						return { type: "oauth", access: "a", refresh: "r", expires: Date.now() + 60_000 };
					},
					refresh: async (credential) => credential,
					toAuth: async (credential) => ({ apiKey: credential.access }),
				},
			},
			models: [],
			api: openAICompletionsApi(),
		}),
	);
	const workspace = await openWorkspace({ root: mkdtempSync(join(tmpdir(), "omo-auth-")), data: store });
	const session = createSession({ workspace, runtime, configDir: settings });
	const interaction: AuthInteraction = { prompt: async () => "", notify: () => {} };
	await session.signIn("acme", "oauth", interaction);
	assert.equal(given?.agentName, "on-my-own");
	assert.equal(given?.getDeviceId?.(), readConfig(settings).deviceId);
	assert.deepEqual(runtime.status("acme"), { type: "oauth", source: "stored credential" });
	assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(settings, "auth.json"), "utf8"))), ["acme"]);
	await session.signOut("acme");
	assert.equal(runtime.status("acme"), undefined);
	assert.deepEqual(readdirSync(piDir), ["auth.json"]);
	await session.dispose();
});

/** A session with only the given providers and stored sign-ins, whose sign-in runs `signIn` in place of a real one. */
function fakeRuntime(
	providers: { id: string; name: string; oauth?: boolean; apiKey?: "login" | "ambient" }[],
	stored: { providerId: string; type: "oauth" | "api_key" }[] = [],
	signIn: (interaction: { prompt(p: unknown): Promise<string> }) => Promise<void> = async () => {},
) {
	const full = providers.map((p) => ({
		id: p.id,
		name: p.name,
		auth: {
			oauth: p.oauth ? { name: `${p.name} account`, login: async () => ({}) } : undefined,
			apiKey: p.apiKey ? { name: `${p.name} credentials`, login: p.apiKey === "login" ? async () => ({}) : undefined } : undefined,
		},
	}));
	const logins: string[] = [];
	const runtime = {
		providers: () => full,
		provider: (id: string) => full.find((p) => p.id === id),
		status: () => undefined,
		listCredentials: async () => stored,
	};
	const session = {
		runtime,
		signIn: async (id: string, _type: string, interaction: { prompt(p: unknown): Promise<string> }) => {
			logins.push(id);
			await signIn(interaction);
		},
		signOut: async () => {},
	};
	return { runtime: session, logins };
}

/** createAuth on a terminal that is never drawn, keeping what it shows and says. */
async function fakeAuth(session: object) {
	const { TuiMainScreen } = await import("@earendil-works/pi-tui");
	const { createAuth } = await import("../src/auth.ts");
	const { createTheme } = await import("../src/theme.ts");
	const host = {
		shown: undefined as { render(width: number): string[]; handleInput?(data: string): void } | undefined,
		said: [] as string[],
		restored: 0,
	};
	const auth = createAuth({
		tui: new TuiMainScreen(new FakeTerminal()),
		theme: createTheme("dark"),
		session: session as never,
		show: (component) => {
			host.shown = component;
		},
		restore: () => {
			host.restored++;
			host.shown = undefined;
		},
		say: (text) => host.said.push(text),
	});
	const screen = () => stripTerminalSequences(host.shown?.render(100).join("\n") ?? "");
	return { auth, host, screen };
}

const order = (shown: string, names: string[]) => names.map((n) => shown.indexOf(n));
const ascending = (at: number[]) => at.every((v, i) => v >= 0 && (i === 0 || v > at[i - 1]));

test("/login and /logout list OpenRouter first, then the rest by name", async () => {
	const providers = [
		{ id: "zai", name: "Z.AI", oauth: true },
		{ id: "anthropic", name: "Anthropic", oauth: true },
		{ id: "openrouter", name: "OpenRouter", oauth: true },
		{ id: "radius", name: "Radius", oauth: true },
	];
	const stored = providers.map((p) => ({ providerId: p.id, type: "oauth" as const }));
	const { runtime } = fakeRuntime(providers, stored);
	const { auth, host, screen } = await fakeAuth(runtime);
	const expected = ["OpenRouter", "Anthropic", "Radius", "Z.AI"];

	auth.login();
	host.shown?.handleInput?.("\r"); // an account
	assert.match(screen(), /Select provider to configure/);
	assert.ok(ascending(order(screen(), expected)), screen());
	assert.match(screen(), /→ OpenRouter ✦ • not configured/);

	await auth.logout();
	assert.ok(ascending(order(screen(), expected)), screen());
});

test("/login <provider> takes only an exact id or name, ignoring case and surrounding space", async () => {
	const { runtime, logins } = fakeRuntime([
		{ id: "openrouter", name: "OpenRouter", apiKey: "login" },
		{ id: "openai", name: "OpenAI", apiKey: "login" },
	]);
	const { auth, host, screen } = await fakeAuth(runtime);
	auth.login("  OPENROUTER ");
	await new Promise((r) => setTimeout(r, 10));
	assert.deepEqual(logins, ["openrouter"]);
	assert.deepEqual(host.said, ["saved the API key for OpenRouter"]);

	auth.login("open");
	assert.deepEqual(logins, ["openrouter"]);
	assert.match(screen(), /> open/); // the narrowed list, not a sign-in
});

test("a busy sign-in port is reported in omo's words", async () => {
	const { runtime } = fakeRuntime([{ id: "openai-codex", name: "ChatGPT", oauth: true }], [], async () => {
		throw new Error("Port 1455 is in use, probably by an unfinished login in another pi session or by the Codex CLI. Cancel that login and try again.");
	});
	const { auth, host } = await fakeAuth(runtime);
	auth.login("openai-codex");
	await new Promise((r) => setTimeout(r, 10));
	assert.deepEqual(host.said, [
		"error: could not sign in to ChatGPT: Port 1455 is in use, probably by an unfinished sign-in in another omo or pi session, or by the Codex CLI. Cancel it and try again.",
	]);
});

test("a pasted-code prompt is withdrawn when its signal aborts, as when the browser's callback wins", async () => {
	let outcome: Promise<string> | undefined;
	const { runtime } = fakeRuntime([{ id: "anthropic", name: "Anthropic", oauth: true }], [], async (interaction) => {
		const callback = new AbortController();
		const answer = interaction.prompt({ type: "manual_code", message: "Paste the code", signal: callback.signal });
		callback.abort();
		outcome = Promise.race([
			answer.then(
				() => "answered",
				(error: Error) => `withdrawn: ${error.message}`,
			),
			new Promise<string>((r) => setTimeout(() => r("still waiting"), 200)),
		]);
		await outcome;
	});
	const { auth, host } = await fakeAuth(runtime);
	auth.login("anthropic");
	await new Promise((r) => setTimeout(r, 10));
	assert.equal(await outcome, "withdrawn: Login cancelled");
	await new Promise((r) => setTimeout(r, 10));
	assert.deepEqual(host.said, ["signed in to Anthropic"]);
});

test("a provider whose key comes from the environment shows a setup note, and esc goes back", async () => {
	const { runtime, logins } = fakeRuntime([{ id: "amazon-bedrock", name: "Amazon Bedrock", apiKey: "ambient" }]);
	const { auth, host, screen } = await fakeAuth(runtime);
	auth.login("amazon-bedrock");
	assert.match(screen(), /Amazon Bedrock setup/);
	assert.match(screen(), /Amazon Bedrock credentials is configured outside omo/);
	host.shown?.handleInput?.("\x1b");
	assert.equal(host.shown, undefined);
	assert.ok(host.restored > 0);
	assert.deepEqual(logins, []);
});
