// Settings and the store in a new temporary folder, however the test is run: never the person's own.
import "./isolate.ts";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Ledger } from "../src/ledger.ts";
import { Catalog } from "../src/units.ts";

const temp = () => mkdtempSync(join(tmpdir(), "omo-ledger-"));
const header = `${JSON.stringify({ kind: "ledger", at: "2026-01-01T00:00:00.000Z", v: 4, norm: 1 })}\n`;
const line = (text: string, at = "2026-01-01T00:00:00.000Z", folder = "elsewhere") => `${JSON.stringify({ kind: "query", at, id: text, text, folder })}\n`;
const queries = (ledger: Ledger) => ledger.events.flatMap((e) => (e.kind === "query" ? [e.text] : []));

/** A fresh store whose record holds these lines after its header. */
function record(lines: string): string {
	const data = temp();
	writeFileSync(join(data, "ledger.jsonl"), header + lines);
	return data;
}

test("a new record starts with its format, and a record in another format is refused", () => {
	const data = temp();
	new Ledger(data);
	const { kind, v, norm } = JSON.parse(readFileSync(join(data, "ledger.jsonl"), "utf8"));
	assert.deepEqual({ kind, v, norm }, { kind: "ledger", v: 4, norm: 1 });
	// Only a first line cut off mid-append: a new record, not a refusal.
	const cut = temp();
	writeFileSync(join(cut, "ledger.jsonl"), '{"kind":"ledger","at":"2026');
	assert.equal(new Ledger(cut).events[0].kind, "ledger");
	// An older omo's record, moved into the store by hand, has no header.
	const old = temp();
	writeFileSync(join(old, "ledger.jsonl"), line("first"));
	assert.throws(() => new Ledger(old), /this omo reads format 4/);
	const newer = temp();
	writeFileSync(join(newer, "ledger.jsonl"), `${JSON.stringify({ kind: "ledger", at: "2026-01-01T00:00:00.000Z", v: 5, norm: 1 })}\n`);
	assert.throws(() => new Ledger(newer), /this omo reads format 4/);
});

test("a last line cut off mid-append is dropped, and the next append starts on its own line", () => {
	const data = record(`${line("first")}{"kind":"query","at":"2026-01-01T00:00:0`);
	const ledger = new Ledger(data);
	assert.deepEqual(queries(ledger), ["first"]);
	ledger.recordQuery("second");
	assert.deepEqual(queries(new Ledger(data)), ["first", "second"]);
	assert.equal(readFileSync(join(data, "ledger.jsonl"), "utf8").split("\n").length, 4);
});

test("a complete last record without its newline is kept and the next append does not join it", () => {
	const data = record(line("first").trimEnd());
	new Ledger(data).recordQuery("second");
	assert.deepEqual(queries(new Ledger(data)), ["first", "second"]);
});

test("a malformed line before the last is corruption and names its line", () => {
	assert.throws(() => new Ledger(record(`${line("first")}not json\n${line("third")}`)), /Line 3 of your record is broken/);
	// A malformed last line that was written whole is corruption too.
	assert.throws(() => new Ledger(record(`${line("first")}not json\n`)), /Line 3 of your record is broken/);
});

test("what follows names the latest query in this folder, not another folder's", () => {
	const data = record(line("later", "2026-01-02T00:00:00.000Z"));
	const ledger = new Ledger(data, "here");
	assert.deepEqual(queries(ledger), ["later"]);
	// The record's latest query is about another folder's sources.
	assert.equal(ledger.currentQuery(), undefined);
	ledger.recordNote("before asking");
	const note = ledger.events.at(-1);
	assert.equal(note?.kind === "note" && note.query, undefined);
	const id = ledger.recordQuery("now");
	ledger.recordRead(["s_x:1"]);
	const read = ledger.events.at(-1);
	assert.equal(read?.kind === "read" && read.query, id);
});

test("each unit and each version of its source is written once, when first pointed at, across restarts", () => {
	const dir = temp();
	writeFileSync(join(dir, "a.md"), "One paragraph.\n\nAnother paragraph.\n");
	const catalog = new Catalog(dir);
	const [one, two] = catalog.unitsOf("a.md").map((u) => [u.id!]);
	const data = temp();
	const ledger = new Ledger(data);
	ledger.noteUnits(catalog, [one, one, two]);
	ledger.noteUnits(catalog, [two]);
	const written = (l: Ledger) => l.events.filter((e) => e.kind === "unit" || e.kind === "source").map((e) => e.kind);
	assert.deepEqual(written(ledger), ["source", "unit", "unit"]);
	const unit = ledger.quotes()[0];
	assert.deepEqual([unit.id, unit.exact, unit.suffix], [one[0], "One paragraph.", "\n\nAnother paragraph."]);

	const later = new Ledger(data);
	later.noteUnits(catalog, [one, two]);
	assert.deepEqual(written(later), ["source", "unit", "unit"]);
	assert.deepEqual(later.sources().map((s) => s.place), [join(dir, "a.md")]);
});
