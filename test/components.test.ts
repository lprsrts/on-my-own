// Settings and the store in a new temporary folder, however the test is run: never the person's own.
import "./isolate.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Api, Model, ModelThinkingLevel } from "@earendil-works/pi-ai";
import { type Component, stripTerminalSequences } from "@earendil-works/pi-tui";
import { Border, ChoiceSelector, type LoginOption, LoginDialog, ModelSelector, ProviderSelector, ThinkingSelector, UserMessage } from "../src/components.ts";
import { createTheme, keyHint, THEMES, type Theme, themeMode } from "../src/theme.ts";

const UP = "\x1b[A";
const DOWN = "\x1b[B";
const ENTER = "\r";
const ESC = "\x1b";

const theme = createTheme("dark");
/** What the component shows at width 100, without colours or the spaces that pad each line. */
const screen = (component: Component) =>
	component
		.render(100)
		.map((line) => stripTerminalSequences(line).trimEnd())
		.join("\n");
const type = (component: { handleInput(data: string): void }, text: string) => {
	for (const ch of text) component.handleInput(ch);
};

test("themeMode takes a named mode, else the terminal's background from COLORFGBG", () => {
	assert.deepEqual(THEMES, ["system", "dark", "light"]);
	assert.equal(themeMode("dark", { COLORFGBG: "0;15" }), "dark");
	assert.equal(themeMode("light", {}), "light");
	assert.equal(themeMode("system", { COLORFGBG: "0;15" }), "light");
	assert.equal(themeMode(undefined, { COLORFGBG: "0;default;7" }), "light");
	assert.equal(themeMode("solarized", { COLORFGBG: "15;0" }), "dark");
	assert.equal(themeMode(undefined, { COLORFGBG: "0;8" }), "dark");
	assert.equal(themeMode(undefined, {}), "dark");
});

test("both themes paint every part and keep the text", () => {
	for (const mode of ["dark", "light"] as const) {
		const t = createTheme(mode);
		assert.equal(t.mode, mode);
		for (const name of ["accent", "text", "muted", "dim", "success", "warning", "error", "border", "bold"] as const) {
			assert.equal(stripTerminalSequences(t[name]("word")), "word", name);
		}
		for (const paint of [t.markdown.heading, t.markdown.link, t.markdown.quoteBorder, t.selectList.description, t.selectList.selectedText, t.editor.borderColor]) {
			assert.equal(stripTerminalSequences(paint("word")), "word");
		}
		assert.equal(t.markdown.highlightCode, undefined);
		assert.equal(t.editor.selectList, t.selectList);
	}
	assert.notEqual(createTheme("dark").accent("x"), createTheme("light").accent("x"));
	assert.equal(stripTerminalSequences(keyHint(theme, "esc", "cancel")), "esc cancel");
});

test("Border fills the width; UserMessage shows the person's words as given", () => {
	assert.equal(screen(new Border(theme.border)), "─".repeat(100));
	const shown = screen(new UserMessage("✎ Ohm's law, in my words", theme));
	assert.match(shown, /✎ Ohm's law, in my words/);
	assert.equal(shown.split("\n").length, 3);
});

test("ChoiceSelector moves, clamps, scrolls and answers", () => {
	const picked: [string, number][] = [];
	let cancelled = 0;
	const choices = Array.from({ length: 12 }, (_, i) => `choice ${i + 1}`);
	const selector = new ChoiceSelector({ title: "Model", choices, theme, onSelect: (c, i) => picked.push([c, i]), onCancel: () => cancelled++ });
	let shown = screen(selector);
	assert.match(shown, /Model/);
	assert.match(shown, /→ choice 1\n/);
	assert.match(shown, /↑↓ navigate {2}enter select {2}esc cancel/);
	assert.match(shown, /\(1\/12\)/);
	assert.doesNotMatch(shown, /choice 11/);
	selector.handleInput(UP);
	for (let i = 0; i < 20; i++) selector.handleInput(DOWN);
	shown = screen(selector);
	assert.match(shown, /→ choice 12/);
	assert.match(shown, /\(12\/12\)/);
	assert.doesNotMatch(shown, /choice 2\n/);
	selector.handleInput(ENTER);
	selector.handleInput(ESC);
	assert.deepEqual(picked, [["choice 12", 11]]);
	assert.equal(cancelled, 1);

	const short = new ChoiceSelector({ title: "Select authentication method:", choices: ["Sign in with an account", "Sign in with an API key"], theme, onSelect: (c) => picked.push([c, -1]), onCancel: () => {} });
	assert.doesNotMatch(screen(short), /\(1\/2\)/);
	short.handleInput(DOWN);
	short.handleInput(ENTER);
	assert.deepEqual(picked.at(-1), ["Sign in with an API key", -1]);
});

const OPTIONS: LoginOption[] = [
	{ id: "openrouter", name: "OpenRouter", authType: "api_key", method: { name: "API key" } },
	{ id: "anthropic", name: "Anthropic", authType: "oauth", method: { name: "Claude" }, subscription: true },
	{ id: "anthropic", name: "Anthropic", authType: "api_key", status: { type: "oauth", source: "stored credential" } },
	{ id: "openai", name: "OpenAI", authType: "api_key", status: { type: "api_key", source: "OPENAI_API_KEY" } },
	{ id: "github-copilot", name: "GitHub Copilot", authType: "oauth", status: { type: "oauth", source: "stored credential" } },
	{ id: "custom", name: "Custom", authType: "api_key", status: { type: "api_key", source: "models.json" } },
];

test("ProviderSelector lists sign-ins with their state, searches and answers", () => {
	const picked: LoginOption[] = [];
	let cancelled = 0;
	const selector = new ProviderSelector({ mode: "login", options: OPTIONS, preferred: ["openrouter"], theme, onSelect: (o) => picked.push(o), onCancel: () => cancelled++ });
	const lines = screen(selector).split("\n");
	assert.ok(lines.includes(" Select provider to configure:"));
	assert.ok(lines.some((line) => line.startsWith(" → OpenRouter ✦ [API key] • not configured")));
	assert.ok(lines.some((line) => line.startsWith("   Anthropic [subscription] • not configured")));
	assert.ok(lines.some((line) => line.startsWith("   Anthropic [API key] • account configured")));
	assert.ok(lines.some((line) => line.startsWith("   OpenAI [API key] ✓ env: OPENAI_API_KEY")));
	assert.ok(lines.some((line) => line.startsWith("   GitHub Copilot [account] ✓ configured")));
	assert.ok(lines.some((line) => line.startsWith("   Custom [API key] ✓ models.json")));
	assert.deepEqual(lines.filter((line) => /^ [→ ] /.test(line)).map((line) => line.slice(3).split(/ \[| ✦/)[0]), ["OpenRouter", "Anthropic", "Anthropic", "OpenAI", "GitHub Copilot", "Custom"]);

	selector.handleInput(DOWN);
	selector.handleInput(DOWN);
	selector.handleInput(ENTER);
	assert.equal(picked.at(-1), OPTIONS[2]);
	type(selector, "copilot");
	assert.match(screen(selector), /> copilot/);
	assert.match(screen(selector), /→ GitHub Copilot/);
	selector.handleInput(ENTER);
	assert.equal(picked.at(-1), OPTIONS[4]);
	type(selector, "zzz");
	assert.match(screen(selector), /No matching providers/);
	selector.handleInput(ENTER);
	assert.equal(picked.length, 2);
	selector.handleInput(ESC);
	assert.equal(cancelled, 1);

	const searched = new ProviderSelector({ mode: "login", options: OPTIONS, search: "openr", theme, onSelect: () => {}, onCancel: () => {} });
	assert.match(screen(searched), /> openr/);
	assert.match(screen(searched), /\n → OpenRouter \[API key\] • not configured\n/);
	assert.doesNotMatch(screen(searched), /✦/);
	type(searched, "o");
	assert.match(screen(searched), /> openro/);

	const one = [{ id: "anthropic", name: "Anthropic", authType: "api_key" }] as const;
	assert.doesNotMatch(screen(new ProviderSelector({ mode: "login", options: one, theme, onSelect: () => {}, onCancel: () => {} })), /\[/);
	assert.match(screen(new ProviderSelector({ mode: "login", options: [], theme, onSelect: () => {}, onCancel: () => {} })), /No providers available/);
	const empty = new ProviderSelector({ mode: "logout", options: [], theme, onSelect: () => {}, onCancel: () => {} });
	assert.match(screen(empty), /Select provider to sign out of:/);
	assert.match(screen(empty), /No stored sign-ins/);
	empty.handleInput(DOWN);
	empty.handleInput(ENTER);
});

test("ProviderSelector pages through a long list", () => {
	const many = Array.from({ length: 20 }, (_, i): LoginOption => ({ id: `p${i}`, name: `Provider ${i}`, authType: "api_key" }));
	const picked: LoginOption[] = [];
	const selector = new ProviderSelector({ mode: "login", options: many, theme, onSelect: (o) => picked.push(o), onCancel: () => {} });
	assert.equal(screen(selector).split("\n").filter((line) => line.includes("Provider ")).length, 8);
	assert.match(screen(selector), /\(1\/20\)/);
	selector.handleInput("\x1b[6~");
	assert.match(screen(selector), /→ Provider 8\b/);
	selector.handleInput(ENTER);
	assert.equal(picked[0]?.id, "p8");
});

const model = (provider: string, id: string): Model<Api> =>
	({ provider, id, name: id.toUpperCase(), api: "openai-completions", baseUrl: "http://127.0.0.1", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000, maxTokens: 100 }) as Model<Api>;

test("ModelSelector puts the current model first, searches and answers", () => {
	const models = [model("zeta", "z-1"), model("alpha", "a-1"), model("beta", "b-1"), model("alpha", "a-2")];
	const picked: Model<Api>[] = [];
	let cancelled = 0;
	const selector = new ModelSelector({ models, current: models[2], note: "for notes", theme, onSelect: (m) => picked.push(m), onCancel: () => cancelled++ });
	let shown = screen(selector);
	assert.match(shown, /Signed-in providers only · \/login for more/);
	assert.match(shown, /for notes/);
	assert.match(shown, /enter select {2}esc cancel/);
	const rows = shown.split("\n").filter((line) => line.includes(" ["));
	assert.deepEqual(rows.map((line) => line.trim()), ["→ b-1 [beta] ✓", "a-1 [alpha]", "a-2 [alpha]", "z-1 [zeta]"]);
	selector.handleInput(UP);
	selector.handleInput(DOWN);
	selector.handleInput(DOWN);
	selector.handleInput(ENTER);
	assert.equal(picked.at(-1), models[3]);

	type(selector, "zzz-no-such-model");
	shown = screen(selector);
	assert.match(shown, /> zzz-no-such-model/);
	assert.match(shown, /No matching models/);
	for (let i = 0; i < 17; i++) selector.handleInput("\x7f");
	type(selector, "zeta");
	assert.match(screen(selector), /→ z-1 \[zeta\]/);
	selector.handleInput(ENTER);
	assert.equal(picked.at(-1), models[0]);
	selector.handleInput(ESC);
	assert.equal(cancelled, 1);

	const fresh = new ModelSelector({ models, search: "alpha", theme, onSelect: (m) => picked.push(m), onCancel: () => {} });
	assert.match(screen(fresh), /> alpha/);
	type(fresh, "\x7f");
	assert.match(screen(fresh), /> alph\b/);
	fresh.handleInput(ENTER);
	assert.equal(picked.at(-1)?.provider, "alpha");
	assert.match(screen(new ModelSelector({ models: [], theme, onSelect: () => {}, onCancel: () => {} })), /No models: sign in with \/login/);
});

test("ThinkingSelector shows the levels with the current one ticked", () => {
	const picked: ModelThinkingLevel[] = [];
	let cancelled = 0;
	const levels: ModelThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
	const selector = new ThinkingSelector({ levels, current: "high", note: "for notes", theme, onSelect: (l) => picked.push(l), onCancel: () => cancelled++ });
	const shown = screen(selector);
	assert.match(shown, /Thinking Level/);
	assert.match(shown, /for notes/);
	assert.match(shown, /✓ high +Deep reasoning \(~16k tokens\)/);
	assert.match(shown, / {2}off +No reasoning/);
	assert.match(shown, /max +Maximum reasoning/);
	assert.match(shown, /enter select {2}esc cancel/);
	assert.doesNotMatch(shown, /cycles thinking levels|set as default/);
	selector.handleInput(DOWN);
	selector.handleInput(ENTER);
	assert.deepEqual(picked, ["xhigh"]);
	selector.handleInput(ESC);
	assert.equal(cancelled, 1);
});

/** A sign-in dialog that records what it would open and how often it asked to be drawn. */
function dialog(title = "Sign in", t: Theme = theme) {
	const opened: string[] = [];
	const state = { renders: 0, cancelled: 0 };
	const d = new LoginDialog({ tui: { requestRender: () => state.renders++ }, title, theme: t, onCancel: () => state.cancelled++, openUrl: (url) => opened.push(url) });
	return { d, opened, state };
}

test("LoginDialog shows a sign-in page and opens it with the given opener", () => {
	const { d, opened, state } = dialog();
	d.showAuth("https://example.com/auth?x=1", "Finish in the browser");
	const shown = screen(d);
	assert.match(shown, /Sign in/);
	assert.match(shown, /https:\/\/example\.com\/auth\?x=1/);
	assert.match(shown, /Finish in the browser/);
	assert.deepEqual(opened, ["https://example.com/auth?x=1"]);
	assert.match(d.render(100).join("\n"), /\x1b\]8;;https:\/\/example\.com\/auth\?x=1/);
	d.showAuth("file:///etc/passwd");
	assert.deepEqual(opened, ["https://example.com/auth?x=1"]);
	assert.doesNotMatch(screen(d), /example\.com/);
	d.showDeviceCode({ userCode: "ABCD-1234", verificationUri: "https://example.com/device" });
	assert.match(screen(d), /https:\/\/example\.com\/device\n[\s\S]*Enter code: ABCD-1234/);
	assert.equal(opened.length, 1);
	d.showWaiting("Waiting for the browser");
	d.showProgress("Checking");
	assert.match(screen(d), /Waiting for the browser\n.*\(esc to cancel\)\n.*Checking/);
	assert.ok(state.renders >= 5);
});

test("LoginDialog prompts resolve with what was typed", async () => {
	const { d } = dialog();
	d.focused = true;
	const answer = d.showPrompt("Paste your key", "sk-...");
	assert.match(screen(d), /Paste your key\n.*e\.g\., sk-\.\.\.\n>\n.*\(esc to cancel, enter to submit\)/);
	type(d, "key-1");
	d.handleInput(ENTER);
	assert.equal(await answer, "key-1");
	assert.match(screen(d), /> key-1/);
	const manual = d.showManualInput("Paste the address you were sent to");
	assert.match(screen(d), /Paste the address you were sent to\n>\n.*\(esc to cancel\)/);
	type(d, "http://localhost/cb");
	d.handleInput(ENTER);
	assert.equal(await manual, "http://localhost/cb");
	type(d, "ignored");
	assert.doesNotMatch(screen(d), /ignored/);
	assert.equal(d.signal.aborted, false);
});

test("LoginDialog cancel aborts the sign-in and rejects the open prompt", async () => {
	const { d, state } = dialog();
	const answer = d.showPrompt("Paste your key");
	type(d, "half");
	d.handleInput(ESC);
	await assert.rejects(answer, /^Error: Login cancelled$/);
	assert.equal(d.signal.aborted, true);
	assert.equal(state.cancelled, 1);
	d.handleInput(ESC);
	assert.equal(state.cancelled, 1);

	const info = dialog("Amazon Bedrock setup");
	info.d.showInfo("Amazon Bedrock credentials is configured outside omo, in the environment.", [{ url: "https://example.com/docs", label: "Docs" }], true);
	const shown = screen(info.d);
	assert.match(shown, /Amazon Bedrock setup/);
	assert.match(shown, /configured outside omo, in the environment\.\n.*Docs: https:\/\/example\.com\/docs\n\n.*\(esc to close\)/);
	info.d.handleInput(ESC);
	assert.equal(info.state.cancelled, 1);
	assert.equal(info.d.signal.aborted, true);
});
