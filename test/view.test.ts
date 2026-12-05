// Settings and the store in a new temporary folder, however the test is run: never the person's own.
import "./isolate.ts";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { Understanding } from "../src/graph.ts";
import { Ledger } from "../src/ledger.ts";
import { groupPlaces, inlineMarkdown, isMarkdown, PLAIN, recordLine } from "../src/view.ts";

test("Markdown emphasis, code and links are drawn, not shown as marks, and the words stay", () => {
	const line = "**Ohm's law** states *that* `V = IR`, see [the law](https://example.org) and a\\_b";
	assert.equal(inlineMarkdown(line, PLAIN), "Ohm's law states that V = IR, see the law and a_b");
	const marked = inlineMarkdown(line, { bold: (t) => `<b>${t}</b>`, italic: (t) => `<i>${t}</i>`, code: (t) => `<c>${t}</c>` });
	assert.equal(stripTerminalSequences(marked), "<b>Ohm's law</b> states <i>that</i> <c>V = IR</c>, see the law and a_b");
	assert.deepEqual(["a.md", "b.MARKDOWN", "c.txt"].map(isMarkdown), [true, true, false]);
});

test("the record line counts in plain words", () => {
	const ledger = new Ledger(mkdtempSync(join(tmpdir(), "omo-view-")));
	assert.equal(recordLine(ledger, Understanding.fromLedger(ledger.events)), "0 passages: 0 understood, 0 read, 0 faded, 0 contradicted · 0 notes, 0 accepted");
});

test("places are grouped by source, each once: pages as runs, lines in order", () => {
	const page = (n: number) => ({ source: "thesis.pdf", page: n });
	const lines = (from: number, span: string) => ({ source: "ohm.md", lines: { from, span } });
	assert.deepEqual(groupPlaces([page(21), lines(9, "9"), page(19), page(20), page(21), page(23), lines(3, "3-5"), lines(9, "9"), { source: "https://example.org" }]), [
		"thesis.pdf · pages 19-21, 23",
		"ohm.md:3-5, 9",
		"https://example.org",
	]);
	assert.deepEqual(groupPlaces([page(28), page(28)]), ["thesis.pdf · page 28"]);
});
