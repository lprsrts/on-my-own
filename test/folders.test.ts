// Settings and the store in a new temporary folder, however the test is run: never the person's own.
import "./isolate.ts";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { test } from "node:test";
import { openWorkspace } from "../src/session.ts";
import { adoptMoved, deleteFolder, deleteUnused, findMoved, listFolders } from "../src/store.ts";
import type { Ref } from "../src/units.ts";
import { copyArticles, passage, temp } from "./faux.ts";

const ohm = passage("ohm.md", "**Ohm's law** states that");

/** A folder of the articles opened in the store, with a query and a read under it. */
async function used(data: string, root = copyArticles(temp("root")), query = "what is ohm's law?") {
	const workspace = await openWorkspace({ root, data });
	const ref = (workspace.catalog.snap({ file: ohm.file, startLine: ohm.start_line, endLine: ohm.end_line }) as { ref: Ref }).ref;
	workspace.ledger.noteUnits(workspace.catalog, [ref]);
	workspace.ledger.recordQuery(query);
	workspace.ledger.recordRead(ref);
	workspace.ledger.recordNote(`notes on ${query}`);
	return { workspace, root, key: basename(workspace.room.stateDir) };
}

test("the store lists each folder it knows with its path, what was done in it, and whether it is still there", async () => {
	const data = temp("data");
	// A part of the store left by an omo stopped before it finished reading a folder: no path, no history.
	mkdirSync(join(data, "folders", "0123456789abcdef", "room"), { recursive: true });
	const a = await used(data);
	const b = await used(data, copyArticles(temp("root")), "why do voltages add?");
	const folders = listFolders(data, b.workspace.ledger.events);
	const byKey = new Map(folders.map((f) => [f.key, f]));
	assert.equal(folders[0].key, b.key, "the one used last first");
	assert.deepEqual(
		[a.key, b.key].map((k) => {
			const f = byKey.get(k)!;
			return [f.exists, f.queries, f.reads, f.notes, f.copies];
		}),
		[
			[true, 1, 1, 1, true],
			[true, 1, 1, 1, true],
		],
	);
	assert.equal(byKey.get(a.key)?.root?.endsWith(basename(a.root)), true);
	assert.deepEqual(byKey.get("0123456789abcdef"), { key: "0123456789abcdef", root: undefined, exists: false, queries: 0, reads: 0, notes: 0, copies: true, used: byKey.get("0123456789abcdef")?.used });
});

test("deleting a folder's history leaves its copies and the other folder; deleting all of it leaves nothing of it", async () => {
	const data = temp("data");
	const a = await used(data);
	const b = await used(data, copyArticles(temp("root")), "why do voltages add?");
	assert.equal(deleteFolder(data, a.key, "history"), 3);
	let record = readFileSync(join(data, "ledger.jsonl"), "utf8");
	assert.ok(!record.includes("what is ohm's law?") && !record.includes("notes on what is ohm"));
	assert.ok(record.includes("why do voltages add?"));
	// The quote of the passage read stays: b read it too.
	assert.ok(record.includes('"kind":"unit"'));
	assert.ok(existsSync(join(data, "folders", a.key, "room.json")));

	deleteFolder(data, a.key, "all");
	assert.ok(!existsSync(join(data, "folders", a.key)));
	deleteFolder(data, b.key, "history");
	record = readFileSync(join(data, "ledger.jsonl"), "utf8");
	// Nothing points at the passage now: its quote and its source go too.
	assert.deepEqual(
		record
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l).kind),
		["ledger"],
	);
});

test("a folder moved elsewhere is found by its files, and its history goes on there", async () => {
	const data = temp("data");
	const a = await used(data);
	const moved = join(temp("moved"), "lectures");
	renameSync(a.root, moved);
	const found = findMoved(moved, data);
	assert.equal(found?.key, a.key);
	assert.equal(found?.found, found?.files);
	assert.equal(found?.queries, 1);
	adoptMoved(moved, data, a.key);
	const again = await openWorkspace({ root: moved, data });
	assert.deepEqual(
		again.ledger.history().map((v) => [v.query.text, v.entries.length]),
		[["what is ohm's law?", 2]],
	);
	assert.ok(!existsSync(join(data, "folders", a.key)));
	// Opened again, it is known: nothing is asked.
	assert.equal(findMoved(moved, data), undefined);
});

test("a copy of a folder whose first place is still there is not taken as moved", async () => {
	const data = temp("data");
	await used(data);
	assert.equal(findMoved(copyArticles(temp("root")), data), undefined);
});

test("copies nothing uses go: page images from before they were kept per folder, and web pages no folder has", async () => {
	const data = temp("data");
	await used(data);
	mkdirSync(join(data, "renders"));
	writeFileSync(join(data, "renders", "a.png"), "x".repeat(1000));
	mkdirSync(join(data, "web"));
	writeFileSync(join(data, "web", "0123456789abcdef.html"), "x".repeat(500));
	assert.equal(await deleteUnused(data), 1500);
	assert.ok(!existsSync(join(data, "renders")));
	assert.deepEqual(readdirSync(join(data, "web")), []);
});
