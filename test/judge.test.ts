// Settings and the store in a new temporary folder, however the test is run: never the person's own.
import "./isolate.ts";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Understanding } from "../src/graph.ts";
import { type Judgement, judgeClaimTool } from "../src/guide-tools.ts";
import { Ledger } from "../src/ledger.ts";
import { LocatorError } from "../src/sources.ts";
import { Catalog, type Ref } from "../src/units.ts";

function room(): string {
	const dir = mkdtempSync(join(tmpdir(), "omo-judge-"));
	writeFileSync(join(dir, "v.md"), "# Voltage\n\nVoltage is energy per charge.\nIt is measured in volts.\n\nOne volt is one joule per coulomb.\n");
	return dir;
}
const store = () => mkdtempSync(join(tmpdir(), "omo-judge-store-"));

const call = (tool: ReturnType<typeof judgeClaimTool>, params: Parameters<ReturnType<typeof judgeClaimTool>["execute"]>[1]) => tool.execute("t", params);

/** The ref of the units at these lines of v.md. */
function at(catalog: Catalog, startLine: number, endLine = startLine): Ref {
	const snapped = catalog.snap({ file: "v.md", startLine, endLine });
	if (snapped instanceof LocatorError) throw snapped;
	return snapped.ref;
}

test("judge_claim records pointers that resolve and refuses ones that do not", async () => {
	const dir = room();
	let got: Judgement | undefined;
	const catalog = new Catalog(dir);
	const tool = judgeClaimTool(catalog);
	const p = (start: number, end: number) => ({ file: "v.md", start_line: start, end_line: end });

	await assert.rejects(call(tool, { supports: [p(3, 3)], contradicts: [{ file: "../x.md", start_line: 1, end_line: 1 }], missing: [] }), /x\.md/);
	await assert.rejects(call(tool, { supports: [p(3, 3)], contradicts: [p(3, 3)], missing: [] }), /more than one list/);
	// Two lines of one paragraph are one block, and a block goes in one list only.
	await assert.rejects(call(tool, { supports: [p(3, 3)], contradicts: [p(4, 4)], missing: [] }), /more than one list/);
	await assert.rejects(call(tool, { supports: [p(2, 2)], contradicts: [], missing: [] }), /blank/);
	assert.equal(got, undefined);

	const result = await call(tool, { supports: [p(3, 3), p(4, 4)], contradicts: [p(6, 6)], missing: [] });
	got = result.details;
	assert.equal(result.terminate, true);
	assert.deepEqual(got, { supports: [at(catalog, 3, 4)], opposes: [at(catalog, 6)], missing: [] });
	assert.deepEqual(catalog.locate((got as unknown as Judgement).supports[0]), { file: "v.md", startLine: 3, endLine: 4 });
});

test("a judgement is stored as unit ids, follows the note, and is shown to the guide where the passage is now", () => {
	const dir = room();
	const catalog = new Catalog(dir);
	const data = store();
	const ledger = new Ledger(data);
	const query = ledger.recordQuery("what is a volt?");
	assert.equal(ledger.currentQuery()?.text, "what is a volt?");
	const id = ledger.recordNote("a volt is a joule per coulomb");
	const paragraph = at(catalog, 4);
	ledger.add({ kind: "judged", note: id, supports: [paragraph], opposes: [], missing: [], query, id: "j1" });
	ledger.add({ kind: "verdict", judgement: "j1", rejects: [] });

	const again = new Ledger(data);
	assert.deepEqual(again.events.map((e) => e.kind), ["ledger", "query", "note", "judged", "verdict"]);
	assert.match(again.forGuide(catalog), /wrote in their own words: a volt is a joule per coulomb\nthat note, as you judged it: supported by v\.md:3-4; contradicts none; leaves out none; they accept all of it/);
	const u = Understanding.fromLedger(again.events);
	assert.equal(u.understands(paragraph), true);
	// Nothing model-written is in the file: the judgement is unit ids only.
	const raw = readFileSync(again.file, "utf8").trim().split("\n").at(-2) ?? "";
	assert.deepEqual(Object.keys(JSON.parse(raw)).sort(), ["at", "id", "kind", "missing", "note", "opposes", "query", "supports"]);
	// A passage in a source that is not in the open folder is left out.
	assert.doesNotMatch(again.forGuide(new Catalog(store())), /v\.md/);
});

test("the guide is told which passages are understood, walked through, faded, or contradicted", () => {
	const dir = room();
	const catalog = new Catalog(dir);
	const ledger = new Ledger(store());
	const u = Understanding.fromLedger([]);
	ledger.onAdd = (e) => u.apply(e);
	ledger.recordQuery("what is a volt?");
	ledger.recordRead(at(catalog, 1));
	ledger.recordRead(at(catalog, 3));
	const id = ledger.recordNote("a volt is a joule per coulomb");
	ledger.add({ kind: "judged", note: id, supports: [at(catalog, 6)], opposes: [at(catalog, 3)], missing: [], id: "j1" });
	ledger.add({ kind: "verdict", judgement: "j1", rejects: [] });

	const told = ledger.forGuide(catalog, u);
	assert.match(told, /^understood \(shown in a note whose judgement they accepted\): v\.md:6-6$/m);
	assert.match(told, /^walked through, not yet shown in their own words: v\.md:1-1$/m);
	assert.match(told, /^contradicted by a note whose judgement they accepted, not reread since: v\.md:3-4$/m);
	assert.doesNotMatch(told, /^read: /m);
	const later = ledger.forGuide(catalog, u, new Date(Date.now() + 365 * 86_400_000));
	assert.match(later, /^understood before, now faded: v\.md:6-6$/m);
	assert.match(later, /^walked through, not yet shown in their own words: v\.md:1-1$/m);
});
