// Settings and the store in a new temporary folder, however the test is run: never the person's own.
import "./isolate.ts";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { providerCompletions } from "../src/auth.ts";
import {
	CommandCompletion,
	exactLevel,
	exactModel,
	modelCompletions,
	modelId,
	scopeLevels,
	slashCommands,
	splitScope,
	thinkingCompletions,
	thinkingOf,
} from "../src/commands.ts";
import { createRuntime } from "../src/models.ts";
import { createSession, openWorkspace } from "../src/session.ts";
import { env } from "./faux.ts";

// Two made-up providers, signed in to with a literal key, that share one model id. Nothing is ever sent to them.
async function guide() {
	const settings = mkdtempSync(join(tmpdir(), "omo-commands-"));
	const provider = (models: object[]) => ({ baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions", apiKey: "placeholder", models });
	writeFileSync(
		join(settings, "models.json"),
		JSON.stringify({
			providers: {
				alpha: provider([{ id: "sage", reasoning: true }, { id: "plain" }]),
				beta: provider([{ id: "sage", reasoning: true, thinkingLevelMap: { xhigh: "xhigh" } }, { id: "only-beta" }]),
			},
		}),
	);
	const root = mkdtempSync(join(tmpdir(), "omo-commands-room-"));
	const workspace = await openWorkspace({ root, data: mkdtempSync(join(tmpdir(), "omo-commands-data-")) });
	const runtime = await createRuntime({ dir: settings, authContext: env() });
	return createSession({ workspace, runtime, configDir: settings, overrides: { models: { map: "alpha/sage", judge: "alpha/plain" } } });
}

const values = (items: { value: string }[] | null) => (items ?? []).map((i) => i.value);

test("/model completes task words and signed-in models, then that task's models after a task word", async () => {
	const g = await guide();
	const all = modelCompletions(g, "");
	assert.deepEqual(values(all).slice(0, 3), ["map ", "judge ", "transcribe "]);
	// Two providers offer sage, so the provider is named.
	assert.equal(all[0].description, "paths · alpha/sage");
	assert.equal(all[1].description, "notes · plain");
	const sage = all.find((i) => i.value === "alpha/sage");
	assert.deepEqual(sage, { value: "alpha/sage", label: "sage", description: "alpha · now for paths and transcripts" });
	assert.ok(values(all).includes("beta/only-beta"));

	assert.equal(values(modelCompletions(g, "ju"))[0], "judge ");
	assert.ok(values(modelCompletions(g, "only")).includes("beta/only-beta"));
	assert.ok(!values(modelCompletions(g, "only")).includes("map "));

	const judge = values(modelCompletions(g, "judge sag"));
	assert.ok(judge.length > 0 && judge.every((v) => v.startsWith("judge ")));
	assert.ok(judge.includes("judge alpha/sage") && judge.includes("judge beta/sage"));
	assert.ok(!judge.includes("judge alpha/plain"));
	// After a task word, only that task's model is marked.
	assert.equal(modelCompletions(g, "judge sag").find((i) => i.value === "judge alpha/sage")?.description, "alpha");
	assert.equal(modelId(g, "judge"), "plain");
	g.dispose();
});

test("/thinking completes task words and the levels each task's model offers", async () => {
	const g = await guide();
	const all = thinkingCompletions(g, "");
	assert.deepEqual(values(all).slice(0, 3), ["map ", "judge ", "transcribe "]);
	assert.equal(all[1].description, "notes · off");
	assert.deepEqual(values(all).slice(3), g.choice("map")!.levels);
	assert.ok(values(thinkingCompletions(g, "map ")).every((v) => v.startsWith("map ")));
	assert.equal(thinkingCompletions(g, "map ").find((i) => i.value === `map ${thinkingOf(g, "map")}`)?.description, "now for paths");
	// The notes model cannot think, so off is all it offers.
	assert.deepEqual(values(thinkingCompletions(g, "judge ")), ["judge off"]);
	assert.ok(values(thinkingCompletions(g, "map hi")).includes("map high"));

	// For all tasks, the levels any task's model offers, in order; after a task word, only that task is marked.
	g.setModel("judge", g.runtime.available().find((m) => m.provider === "beta" && m.id === "sage")!);
	assert.ok(!g.choice("map")!.levels.includes("xhigh"));
	assert.deepEqual(scopeLevels(g, "all"), g.choice("judge")!.levels);
	assert.equal(values(thinkingCompletions(g, "")).at(-1), "xhigh");
	assert.equal(exactLevel("xhigh", scopeLevels(g, "all")), "xhigh");
	const level = thinkingOf(g, "map");
	assert.equal(thinkingCompletions(g, "judge ").find((i) => i.value === `judge ${level}`)?.description, "now for notes");
	assert.equal(thinkingCompletions(g, "map ").find((i) => i.value === `map ${level}`)?.description, "now for paths");
	g.dispose();
});

test("a model or level named exactly is found; anything else is left to the selector", async () => {
	const g = await guide();
	const models = g.runtime.available();
	assert.equal(exactModel("alpha/sage", models)?.provider, "alpha");
	assert.equal(exactModel("BETA/Sage", models)?.provider, "beta");
	assert.equal(exactModel("only-beta", models)?.provider, "beta");
	// Offered by two providers, so not exact.
	assert.equal(exactModel("sage", models), undefined);
	assert.equal(exactModel("sag", models), undefined);

	assert.deepEqual(splitScope("judge alpha/sage"), { scope: "judge", term: "alpha/sage" });
	assert.deepEqual(splitScope("map"), { scope: "map", term: "" });
	assert.deepEqual(splitScope("gpt 6"), { scope: "all", term: "gpt 6" });

	assert.equal(exactLevel("High", g.choice("map")!.levels), "high");
	assert.equal(exactLevel("high", g.choice("judge")!.levels), undefined);
	g.dispose();
});

test("/login completes providers with the ways each can be signed in to", async () => {
	const g = await guide();
	const openai = providerCompletions(g.runtime, "openai").find((i) => i.value === "openai");
	assert.ok(openai);
	assert.match(openai.description ?? "", /API key/);
	g.dispose();
});

test("Tab after a command lists its arguments, and an argument typed in full lists nothing", async () => {
	const g = await guide();
	const completion = new CommandCompletion(slashCommands(g), tmpdir());
	const suggest = (line: string, force: boolean) => completion.getSuggestions([line], 0, line.length, { signal: new AbortController().signal, force });
	// pi-tui's Tab asks with force, which would list files.
	assert.deepEqual(values((await suggest("/model ", true))?.items ?? null).slice(0, 2), ["map ", "judge "]);
	assert.ok(values((await suggest("/model map ", true))?.items ?? null).includes("map alpha/sage"));
	assert.equal(await suggest("/model map", false), null);
	assert.equal(await suggest("/thinking map HIGH", false), null);
	assert.equal(await suggest("/outside on", false), null);
	assert.ok(await suggest("/thinking map hi", false));
	g.dispose();
});
