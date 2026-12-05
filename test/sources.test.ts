// Settings and the store in a new temporary folder, however the test is run: never the person's own.
import "./isolate.ts";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Understanding } from "../src/graph.ts";
import { Ledger } from "../src/ledger.ts";
import { LocatorError, resolvePassage } from "../src/sources.ts";
import { Catalog } from "../src/units.ts";
import { copyArticles } from "./faux.ts";

const root = copyArticles(mkdtempSync(join(tmpdir(), "omo-sources-")));

test("a passage is the exact bytes of the source lines", () => {
	const p = resolvePassage(root, { file: "voltage.md", startLine: 3, endLine: 4 });
	const lines = readFileSync(join(root, "voltage.md"), "utf8").split("\n");
	assert.equal(p.text, `${lines[2]}\n${lines[3]}`);
	assert.equal(p.file, "voltage.md");
});

test("pointers that are not real source text are refused", () => {
	const bad = [
		{ file: "missing.md", startLine: 1, endLine: 1 },
		{ file: "../../package.json", startLine: 1, endLine: 1 },
		{ file: "voltage.md", startLine: 5, endLine: 9999 },
		{ file: "voltage.md", startLine: 3, endLine: 2 },
		{ file: "voltage.md", startLine: 2, endLine: 2 },
	];
	for (const loc of bad) assert.throws(() => resolvePassage(root, loc), LocatorError, JSON.stringify(loc));
});

test("the ledger persists reads", () => {
	const dir = mkdtempSync(join(tmpdir(), "omo-"));
	const data = mkdtempSync(join(tmpdir(), "omo-store-"));
	writeFileSync(join(dir, "a.md"), "one\n\ntwo\n");
	const catalog = new Catalog(dir);
	const ledger = new Ledger(data);
	ledger.recordQuery("what is two?");
	const two = [catalog.unitsOf("a.md")[1].id!];
	ledger.recordRead(two);

	const again = new Ledger(data);
	assert.equal(Understanding.fromLedger(again.events).state(two), "walked");
	assert.match(again.forGuide(catalog), /searched for: what is two\?\nread: a\.md:3-3/);

});
