// Settings and the store in a new temporary folder, however the test is run: never the person's own.
import "./isolate.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { LocatorError } from "../src/sources.ts";
import { Catalog, MAX_UNIT_LINES, segment } from "../src/units.ts";

const lines = (text: string, mode: "markdown" | "blocks" = "markdown") => segment(text, mode).map((u) => [u.start, u.end]);

test("markdown: headings, paragraphs, fences, formulas and list items are units", () => {
	assert.deepEqual(lines("# Heading\nA paragraph\nof two lines.\n"), [[1, 1], [2, 3]]);
	assert.deepEqual(lines("Before.\n\n```\ncode\n\nmore code\n```\n\nAfter.\n"), [[1, 1], [3, 7], [9, 9]]);
	assert.deepEqual(lines("Before.\n\n$$\na = b\n\nc = d\n$$\n\nAfter.\n"), [[1, 1], [3, 7], [9, 9]]);
	// Short items are grouped up to six lines; a longer item is a unit of its own.
	assert.deepEqual(lines("- a\n- b\n- c\n- long\n  item\n  here\n- d\n"), [[1, 3], [4, 6], [7, 7]]);
	assert.deepEqual(lines(Array.from({ length: 8 }, (_, i) => `- item ${i}`).join("\n")), [[1, 6], [7, 8]]);
	const text = "# Heading\n\nA paragraph\nof two lines.\n\n- a\n- b\n";
	assert.deepEqual(lines(text.replaceAll("\n", "\r\n")), lines(text));
	assert.deepEqual(lines(text.replaceAll("\n", "\r")), lines(text));
});

test("blocks: runs of lines, fences kept whole, long blocks cut at sentence ends", () => {
	assert.deepEqual(lines("x = 1\ny = 2\n\n```\na\n\nb\n```\n", "blocks"), [[1, 2], [4, 8]]);
	const long = Array.from({ length: 50 }, (_, i) => (i === 14 ? "End of a sentence." : `word ${i}`)).join("\n");
	const chunks = lines(long, "blocks");
	assert.deepEqual(chunks[0], [1, 15]);
	assert.ok(chunks.every(([s, e]) => e - s + 1 <= MAX_UNIT_LINES));
	assert.equal(chunks.at(-1)![1], 50);
	chunks.slice(1).forEach(([s], i) => assert.equal(s, chunks[i][1] + 1));
});

test("ids ignore whitespace, compatibility forms and soft hyphens, and number repeats", () => {
	const norm = (text: string) => segment(text, "blocks")[0].norm;
	assert.equal(norm("ﬁne  text\nhy­phen"), norm("fine text hyphen"));
	assert.notEqual(norm("Fine text"), norm("fine text"));

	const dir = mkdtempSync(join(tmpdir(), "omo-units-"));
	writeFileSync(join(dir, "a.md"), "Proof.\n\nA step.\n\nProof.\n");
	const ids = new Catalog(dir).unitsOf("a.md").map((u) => u.id!);
	assert.equal(ids[2], `${ids[0]}.1`);
});

test("editing one paragraph keeps the ids of the others", () => {
	const dir = mkdtempSync(join(tmpdir(), "omo-units-"));
	const sources = () => [{ id: "s_a", views: ["a.md"] }];
	writeFileSync(join(dir, "a.md"), "First paragraph.\n\nSecond paragraph.\n\nThird paragraph.\n");
	const before = new Catalog(dir, sources).unitsOf("a.md").map((u) => u.id);
	writeFileSync(join(dir, "a.md"), "First paragraph.\n\nSecond paragraph, edited.\n\nThird paragraph.\n");
	const after = new Catalog(dir, sources).unitsOf("a.md").map((u) => u.id);
	assert.equal(after[0], before[0]);
	assert.notEqual(after[1], before[1]);
	assert.equal(after[2], before[2]);
	assert.match(before[0]!, /^s_a:[0-9a-f]{12}$/);
});

const para = (n: number, length: number) => Array.from({ length }, (_, i) => `Paragraph ${n}, line ${i + 1}`).join("\n");

test("a pointer is widened to the units it mostly covers, and refused when they run too long", () => {
	const dir = mkdtempSync(join(tmpdir(), "omo-units-"));
	writeFileSync(join(dir, "a.md"), `# Title\n\n${para(1, 4)}\n\n${para(2, 4)}\n`);
	writeFileSync(join(dir, "b.txt"), [para(1, 15), para(2, 15), para(3, 15)].join("\n\n"));
	const catalog = new Catalog(dir);
	const at = (file: string, startLine: number, endLine: number) => {
		const snapped = catalog.snap({ file, startLine, endLine });
		return snapped instanceof LocatorError ? snapped.message : [snapped.loc.startLine, snapped.loc.endLine, snapped.ref.length];
	};

	assert.deepEqual(at("a.md", 4, 4), [3, 6, 1], "inside one unit");
	assert.deepEqual(at("a.md", 5, 8), [3, 6, 1], "half of one, a quarter of the next");
	assert.deepEqual(at("a.md", 5, 9), [3, 11, 2], "straddling two");
	assert.deepEqual(at("a.md", 1, 11), [1, 11, 3]);
	assert.match(String(at("b.txt", 5, 40)), /lines 1-15, 17-31, 33-47.*longer than 40 lines/);
	assert.match(String(at("a.md", 2, 2)), /blank/);
});

test("a ref is found again after lines are added above it; an edited unit is aliased only if long enough", () => {
	const dir = mkdtempSync(join(tmpdir(), "omo-units-"));
	const sources = () => [{ id: "s_a", views: ["a.md"] }];
	writeFileSync(join(dir, "a.md"), "Proof.\n\nVoltage is the energy per unit charge.\n");
	const before = new Catalog(dir, sources);
	const snapped = before.snap({ file: "a.md", startLine: 3, endLine: 3 });
	assert.ok(!(snapped instanceof LocatorError));
	const quotes = before.unitsOf("a.md").map((u) => ({ id: u.id!, exact: before.quote(u.id!)!.exact, prefix: "", suffix: "" }));

	writeFileSync(join(dir, "a.md"), "# Preface\n\nNew text.\n\nProof.\n\nVoltage is the energy per unit charge.\n");
	assert.deepEqual(new Catalog(dir, sources).locate(snapped.ref), { file: "a.md", startLine: 7, endLine: 7 });
	assert.equal(new Catalog(dir, sources).locate(["s_elsewhere:000000000000"]), undefined);

	writeFileSync(join(dir, "a.md"), "Proof!\n\nVoltage is the energy per unit of charge.\n");
	const after = new Catalog(dir, sources);
	assert.equal(after.locate(snapped.ref), undefined);
	const alias = after.aliases(quotes);
	assert.deepEqual([...alias.keys()], [snapped.ref[0]]);
	assert.equal(alias.get(snapped.ref[0]), after.unitsOf("a.md")[1].id);
});

test("a lone CR ends a line for units and for the passages they point at", () => {
	const dir = mkdtempSync(join(tmpdir(), "omo-units-"));
	writeFileSync(join(dir, "old.md"), "First line.\rSecond line.\r\rAnother paragraph.\r");
	const snapped = new Catalog(dir).snap({ file: "old.md", startLine: 4, endLine: 4 });
	assert.ok(!(snapped instanceof LocatorError));
	assert.deepEqual(snapped.loc, { file: "old.md", startLine: 4, endLine: 4 });
});

test("an edited unit is aliased to the exact text on a later page, not a near match on an earlier one", () => {
	const dir = mkdtempSync(join(tmpdir(), "omo-units-"));
	const views = ["deck.pdf/p0001.txt", "deck.pdf/p0002.txt"];
	const sources = () => [{ id: "s_deck", views }];
	const fox = "The quick brown fox jumps over the lazy dog today.";
	mkdirSync(join(dir, "deck.pdf"));
	writeFileSync(join(dir, views[0]), "Intro.\n");
	writeFileSync(join(dir, views[1]), `${fox}\n`);
	const before = new Catalog(dir, sources);
	const id = before.unitsOf(views[1])[0].id!;
	const quote = { id, ...before.quote(id)! };

	writeFileSync(join(dir, views[0]), "The quick brown fox jumps over the lazy cat today.\n");
	writeFileSync(join(dir, views[1]), `Recap\n${fox}\n`);
	const after = new Catalog(dir, sources);
	after.aliases([quote]);
	assert.deepEqual(after.locate([id]), { file: views[1], startLine: 1, endLine: 2 });
});
