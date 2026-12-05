// Settings and the store in a new temporary folder, however the test is run: never the person's own.
import "./isolate.ts";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { choose, saveModel, saveThinking } from "../src/choices.ts";
import { readConfig, updateConfig } from "../src/config.ts";
import { Understanding } from "../src/graph.ts";
import { offerPathsTool, type Proposal } from "../src/guide-tools.ts";
import { Ledger } from "../src/ledger.ts";
import { createRuntime } from "../src/models.ts";
import { Catalog, type Ref } from "../src/units.ts";
import { env, MAPPING } from "./faux.ts";

function room(): string {
	const dir = mkdtempSync(join(tmpdir(), "omo-offer-"));
	writeFileSync(join(dir, "v.md"), "# Voltage\n\nCharge is measured in coulombs.\n\nVoltage is energy per charge.\n\nOne volt is one joule per coulomb.\n");
	writeFileSync(join(dir, "w.md"), "# Ohm\n\nResistance is voltage over current.\nIt is measured in ohms.\nOhm's law says it is constant.\nFor many materials, that holds.\n");
	return dir;
}

type Tool = ReturnType<typeof offerPathsTool>;
const p = (start: number, end = start, file = "v.md") => ({ file, start_line: start, end_line: end });
const loc = (n: number) => ({ file: "v.md", startLine: n, endLine: n });
/** A proposal as the person would be shown it: where its passages are in the room. */
const located = (catalog: Catalog, got: Proposal | undefined) =>
	got && { paths: got.paths.map((ref) => catalog.locate(ref)), needs: got.needs.map((n) => ({ passage: catalog.locate(n.passage), needs: catalog.locate(n.needs) })) };

test("offer_paths refuses the whole call when one pointer is not real source text", async () => {
	const dir = room();
	let got: Proposal | undefined;
	const catalog = new Catalog(dir);
	const tool = offerPathsTool(catalog, new Understanding(), { shown: new Set(), ...MAPPING });
	const call = async (t: Tool, params: Parameters<Tool["execute"]>[1]) => {
		const result = await t.execute("t", params);
		got = result.details;
		return result;
	};

	await assert.rejects(call(tool, { paths: [{ ...p(5), needs: [p(3)] }, p(1, 1, "../outside.md")] }), /outside\.md/);
	await assert.rejects(call(tool, { paths: [{ ...p(5), needs: [p(2)] }] }), /blank/);
	assert.equal(got, undefined);

	const result = await call(tool, { paths: [{ ...p(5), needs: [p(3)] }] });
	assert.equal(result.terminate, true);
	assert.deepEqual(located(catalog, got), { paths: [loc(5), loc(3)], needs: [{ passage: loc(5), needs: loc(3) }] });
});

test("offer_paths refuses a needs link that would make a circle, within the call or with links already held", async () => {
	const dir = room();
	const understanding = new Understanding();
	const ledger = new Ledger(mkdtempSync(join(tmpdir(), "omo-offer-store-")));
	ledger.onAdd = (event) => understanding.apply(event);
	let got: Proposal | undefined;
	const catalog = new Catalog(dir);
	const tool = offerPathsTool(catalog, understanding, { shown: new Set(), ...MAPPING });
	const call = async (t: Tool, params: Parameters<Tool["execute"]>[1]) => {
		got = (await t.execute("t", params)).details;
	};
	const ref = (n: number) => (catalog.snap(loc(n)) as { ref: Ref }).ref;

	await assert.rejects(call(tool, { paths: [{ ...p(5), needs: [p(7)] }, { ...p(7), needs: [p(5)] }] }), /v\.md:7-7 cannot need v\.md:5-5: that would make a circle/);
	ledger.add({ kind: "mapped", paths: [ref(7)], needs: [{ passage: ref(7), needs: ref(5) }] });
	await assert.rejects(call(tool, { paths: [{ ...p(5), needs: [p(7)] }] }), /circle/);
	assert.equal(got, undefined);
});

test("offer_paths merges pointers to the same passage, however the path is written", async () => {
	const dir = room();
	let got: Proposal | undefined;
	const catalog = new Catalog(dir);
	const tool = offerPathsTool(catalog, new Understanding(), { shown: new Set(), ...MAPPING });
	const call = async (t: Tool, params: Parameters<Tool["execute"]>[1]) => {
		const result = await t.execute("t", params);
		got = result.details;
		return result;
	};

	await call(tool, { paths: [{ ...p(7), needs: [p(5, 5, "./v.md")] }, p(5), { ...p(7, 7, "@v.md"), needs: [p(5)] }] });
	assert.deepEqual(located(catalog, got)?.paths, [loc(7), loc(5)]);
	assert.equal(got?.needs.length, 2);
	assert.ok(located(catalog, got)?.needs.every((n) => n.passage?.file === "v.md" && n.needs?.file === "v.md"));
});

test("offer_paths widens a pointer to the whole paragraph it is in", async () => {
	const dir = room();
	let got: Proposal | undefined;
	const catalog = new Catalog(dir);
	const tool = offerPathsTool(catalog, new Understanding(), { shown: new Set(), ...MAPPING });
	const call = async (t: Tool, params: Parameters<Tool["execute"]>[1]) => {
		const result = await t.execute("t", params);
		got = result.details;
		return result;
	};
	const paragraph = { file: "w.md", startLine: 3, endLine: 6 };

	await call(tool, { paths: [{ ...p(4, 5, "w.md"), needs: [p(3, 3, "v.md")] }] });
	assert.deepEqual(located(catalog, got), { paths: [paragraph, loc(3)], needs: [{ passage: paragraph, needs: loc(3) }] });
	// Two lines of one paragraph are one passage, which does not need itself.
	await call(tool, { paths: [{ ...p(4, 4, "w.md"), needs: [p(6, 6, "w.md")] }] });
	assert.deepEqual(located(catalog, got), { paths: [paragraph], needs: [] });
});

test("a model is found by provider/id or a bare id, and an unknown or ambiguous one is named in omo's words", async () => {
	const settings = mkdtempSync(join(tmpdir(), "omo-offer-settings-"));
	const runtime = await createRuntime({ dir: settings, authContext: env() });
	const models = runtime.all();
	const providersOf = (id: string) => models.filter((m) => m.id === id);
	const unique = models.find((m) => providersOf(m.id).length === 1);
	const shared = models.find((m) => providersOf(m.id).length > 1);
	assert.ok(unique && shared, "the catalog has an id offered by one provider and one offered by several");
	const name = (m: { provider: string; id: string } | undefined) => m && `${m.provider}/${m.id}`;

	assert.equal(name(choose("map", runtime, settings, { model: unique.id })?.model), name(unique));
	assert.equal(name(choose("judge", runtime, settings, { models: { judge: name(shared) } })?.model), name(shared));
	// Nothing named, saved or signed in to: no model.
	assert.equal(choose("map", runtime, settings, { models: { judge: name(shared) } }), undefined);

	const omoWording = (pattern: RegExp) => (error: Error) => pattern.test(error.message) && !/--/.test(error.message) && /\/login/.test(error.message);
	assert.throws(() => choose("map", runtime, settings, { model: "no-such-model-anywhere-zzz" }), omoWording(/not found/));
	assert.throws(() => choose("map", runtime, settings, { model: shared.id }), omoWording(/ambiguous/));
	assert.throws(() => choose("map", runtime, settings, { models: { map: `${unique.provider}/no-such-model-zzz` } }), /not found for provider/);

	// A task's saved model that no longer exists stops omo, unless a name for this run replaces it.
	saveModel("map", { ...unique, id: "gone-zzz" }, settings);
	assert.throws(() => choose("map", runtime, settings), /models\.map in config\.json: .*not found/);
	assert.equal(name(choose("map", runtime, settings, { model: name(unique) })?.model), name(unique));
	// A saved default that no longer exists is passed over.
	updateConfig((config) => {
		config.models = {};
		config.defaultModel = `${unique.provider}/gone-zzz`;
	}, settings);
	assert.equal(choose("map", runtime, settings), undefined);
	saveModel("all", unique, settings);
	assert.deepEqual([readConfig(settings).defaultModel, readConfig(settings).models], [name(unique), {}]);
	// A saved model whose provider is not signed in is passed over too.
	assert.equal(choose("judge", runtime, settings), undefined);
	// The reply limit lowers a copy of the model.
	assert.equal(choose("map", runtime, settings, { model: name(unique), maxOutputTokens: 1 })?.model.maxTokens, 1);
	assert.notEqual(unique.maxTokens, 1);
});

test("a thinking level comes from the model name, then config.json, then medium, and is clamped to the model", async () => {
	const settings = mkdtempSync(join(tmpdir(), "omo-offer-thinking-"));
	const runtime = await createRuntime({ dir: settings, authContext: env() });
	const name = (m: { provider: string; id: string }) => `${m.provider}/${m.id}`;
	const models = runtime.all();
	const thinker = models.find((m) => m.reasoning && getSupportedThinkingLevels(m).includes("high") && getSupportedThinkingLevels(m).includes("low"));
	const plain = models.find((m) => !m.reasoning);
	assert.ok(thinker && plain, "the catalog has a model that thinks and one that does not");

	const named = { model: `${name(thinker)}:high`, models: { judge: `${name(plain)}:high` } };
	assert.equal(choose("map", runtime, settings, named)?.thinking, "high");
	assert.equal(choose("judge", runtime, settings, named)?.thinking, "off");
	assert.deepEqual(choose("judge", runtime, settings, named)?.levels, ["off"]);

	const run = { model: name(thinker) };
	assert.equal(choose("map", runtime, settings, run)?.thinking, "medium");
	saveThinking("judge", "low", settings);
	assert.deepEqual(readConfig(settings).thinking, { judge: "low" });
	assert.equal(choose("judge", runtime, settings, run)?.thinking, "low");
	saveThinking("all", "high", settings);
	assert.deepEqual([readConfig(settings).thinking, readConfig(settings).defaultThinking], [{}, "high"]);
	saveThinking("judge", "low", settings);
	assert.deepEqual([choose("map", runtime, settings, run)?.thinking, choose("judge", runtime, settings, run)?.thinking], ["high", "low"]);
});
