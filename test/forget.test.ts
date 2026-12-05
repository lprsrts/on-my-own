// Settings and the store in a new temporary folder, however the test is run: never the person's own.
import "./isolate.ts";
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { applyChange, backUp, forgetFolder, forgetNote, forgetQueries, Ledger, type LedgerEvent, moveFolder, owners, rewriteRecord } from "../src/ledger.ts";

const temp = () => mkdtempSync(join(tmpdir(), "omo-forget-"));
const at = "2026-01-01T00:00:00.000Z";
const unit = (id: string): LedgerEvent => ({ kind: "unit", at, id, exact: id, prefix: "", suffix: "" });
const source = (id: string): LedgerEvent => ({ kind: "source", at, id, fingerprint: id, place: `/${id}`, name: id });

/**
 * Two folders, a and b. Before events carried their folder, an offer was the query's before it. In a, query qa1
 * with a detour qa2; in b, qb. Unit s1:1 is read in both folders, s2:1 only in a.
 */
function twoFolders(): LedgerEvent[] {
	return [
		{ kind: "ledger", at, v: 4, norm: 1 },
		source("s1"),
		unit("s1:1"),
		source("s2"),
		unit("s2:1"),
		{ kind: "query", at, id: "qa1", text: "a one", folder: "a" },
		{ kind: "mapped", at, query: "qa1", paths: [["s1:1"], ["s2:1"]], needs: [] },
		{ kind: "offered", at, paths: [["s1:1"], ["s2:1"]] },
		{ kind: "read", at, path: ["s2:1"], query: "qa1" },
		{ kind: "query", at, id: "qb", text: "b", folder: "b" },
		{ kind: "read", at, path: ["s1:1"], query: "qb", folder: "b" },
		{ kind: "query", at, id: "qa2", text: "a two", folder: "a", parent: "qa1" },
		// Written by omo in a while b's query came last overall: its folder says whose it is.
		{ kind: "offered", at, paths: [["s1:1"]], folder: "a" },
		{ kind: "transcribed", at, id: "t1", of: "note", files: [], folder: "a" },
		{ kind: "note", at, id: "n1", text: "my words", query: "qa2", from: "t1", folder: "a" },
		{ kind: "judged", at, id: "j1", note: "n1", supports: [["s1:1"]], opposes: [], missing: [], query: "qa2", folder: "a" },
		{ kind: "verdict", at, judgement: "j1", rejects: [] },
	];
}
const kinds = (events: LedgerEvent[]) => events.map((e) => `${e.kind}${"id" in e ? ` ${e.id}` : ""}`);

test("every event is its folder's and its query's: named, stamped, or the query's before it", () => {
	const events = twoFolders();
	const who = owners(events);
	const of = (i: number) => (who[i] ? `${who[i].folder}/${who[i].query}` : "everyone's");
	assert.deepEqual(
		events.map((e, i) => `${e.kind} ${of(i)}`),
		[
			"ledger everyone's",
			"source everyone's",
			"unit everyone's",
			"source everyone's",
			"unit everyone's",
			"query a/qa1",
			"mapped a/qa1",
			"offered a/qa1",
			"read a/qa1",
			"query b/qb",
			"read b/qb",
			"query a/qa2",
			"offered a/qa2",
			"transcribed a/qa2",
			"note a/qa2",
			"judged a/qa2",
			"verdict a/qa2",
		],
	);
});

test("forgetting a folder leaves out all it did, and the quotes and sources only it pointed at", () => {
	const kept = applyChange(twoFolders(), forgetFolder("a"));
	assert.deepEqual(kinds(kept), ["ledger", "source s1", "unit s1:1", "query qb", "read"]);
	// Forgetting b keeps s1:1: a points at it too.
	assert.deepEqual(kinds(applyChange(twoFolders(), forgetFolder("b"))).filter((k) => k.startsWith("unit")), ["unit s1:1", "unit s2:1"]);
});

test("forgetting a query and its detour, or one note with its judgement, leaves the rest", () => {
	assert.deepEqual(kinds(applyChange(twoFolders(), forgetQueries(new Set(["qa2"])))), [
		"ledger",
		"source s1",
		"unit s1:1",
		"source s2",
		"unit s2:1",
		"query qa1",
		"mapped",
		"offered",
		"read",
		"query qb",
		"read",
	]);
	const events = twoFolders();
	const kept = kinds(applyChange(events, forgetNote(events, "n1")));
	assert.ok(!kept.some((k) => /^(note|judged|verdict|transcribed)/.test(k)), kept.join(", "));
	assert.ok(kept.includes("query qa2"));
});

test("a moved folder's part of the record goes to its new key", () => {
	const moved = applyChange(twoFolders(), moveFolder("a", "a2"));
	assert.deepEqual(
		moved.flatMap((e) => (e.kind === "query" ? [`${e.id} ${e.folder}`] : [])),
		["qa1 a2", "qb b", "qa2 a2"],
	);
	assert.deepEqual(new Set(owners(moved).flatMap((o) => (o?.folder ? [o.folder] : []))), new Set(["a2", "b"]));
});

test("new events carry the folder they were written in; sources and units do not", () => {
	const data = temp();
	const ledger = new Ledger(data, "a");
	ledger.recordQuery("why?");
	ledger.recordRead(["s1:1"]);
	ledger.add({ kind: "unit", id: "s1:1", exact: "x", prefix: "", suffix: "" });
	assert.deepEqual(
		ledger.events.map((e) => `${e.kind} ${e.folder ?? "-"}`),
		["ledger -", "query a", "read a", "unit -"],
	);
});

test("the record is rewritten for good: what another omo appends meanwhile is kept, and the daily copies go", () => {
	const data = temp();
	const file = join(data, "ledger.jsonl");
	writeFileSync(file, twoFolders().map((e) => `${JSON.stringify(e)}\n`).join(""));
	backUp(data, "2026-01-01");
	assert.ok(readFileSync(join(data, "backups", "ledger-2026-01-01.jsonl"), "utf8").includes("my words"));
	// Another omo, in b, appends while the change is made.
	let appended = false;
	const removed = rewriteRecord(data, (e, owner) => {
		if (!appended) {
			appendFileSync(file, `${JSON.stringify({ kind: "read", at, path: ["s1:1"], query: "qb", folder: "b" })}\n`);
			appended = true;
		}
		return forgetFolder("a")(e, owner);
	});
	const after = new Ledger(data, "b");
	assert.equal(removed, 12);
	assert.deepEqual(kinds(after.events), ["ledger", "source s1", "unit s1:1", "query qb", "read", "read"]);
	assert.ok(!readFileSync(file, "utf8").includes("my words"));
	// The copies that held the deleted words are gone; one of the new record is made.
	const copies = readdirSync(join(data, "backups"));
	assert.equal(copies.length, 1);
	assert.ok(!readFileSync(join(data, "backups", copies[0]), "utf8").includes("my words"));
	assert.ok(!existsSync(join(data, "backups", "ledger-2026-01-01.jsonl")) || copies[0] === "ledger-2026-01-01.jsonl");
});

test("daily copies keep the last seven days", () => {
	const data = temp();
	writeFileSync(join(data, "ledger.jsonl"), `${JSON.stringify({ kind: "ledger", at, v: 4, norm: 1 })}\n`);
	for (let day = 1; day <= 9; day++) backUp(data, `2026-01-0${day}`);
	assert.deepEqual(readdirSync(join(data, "backups")), [3, 4, 5, 6, 7, 8, 9].map((d) => `ledger-2026-01-0${d}.jsonl`));
});
