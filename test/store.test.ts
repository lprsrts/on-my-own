// Settings and the store in a new temporary folder, however the test is run: never the person's own.
import "./isolate.ts";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Ledger, RecordError } from "../src/ledger.ts";
import { deleteAside, deleteStore, formatBytes, setAside, storeBytes, viewStore } from "../src/store.ts";

test("the store shows its record and what is set aside; a record set aside makes room for a new one, and deleting asks for nothing more", async () => {
	const dir = join(mkdtempSync(join(tmpdir(), "omo-store-")), "omo");
	new Ledger(dir).recordQuery("what is a volt?");
	mkdirSync(join(dir, "renders"));
	writeFileSync(join(dir, "renders", "a.png"), "x".repeat(2000));
	const view = viewStore(dir);
	assert.equal(view.record?.entries, 1);
	assert.match(view.record?.started ?? "", /^\d{4}-\d\d-\d\d/);
	assert.ok((await storeBytes(dir)) > 2000);
	assert.deepEqual(view.aside, []);

	const name = setAside(dir);
	assert.match(name, /^ledger-.+\.jsonl$/);
	assert.equal(viewStore(dir).record, undefined);
	assert.deepEqual(viewStore(dir).aside.map((a) => a.name), [name]);
	// The next open starts a new record; the one set aside is not read.
	assert.deepEqual(new Ledger(dir).events.map((e) => e.kind), ["ledger"]);

	deleteAside(dir);
	assert.deepEqual(viewStore(dir).aside, []);
	assert.ok(existsSync(join(dir, "ledger.jsonl")));
	deleteStore(dir);
	assert.equal(existsSync(dir), false);
	assert.equal(await storeBytes(dir), 0);
	assert.deepEqual([formatBytes(500), formatBytes(20_000), formatBytes(3_300_000), formatBytes(2_282_000_000)], ["500 B", "20 KB", "3.1 MB", "2.1 GB"]);
});

test("a record omo cannot read is a RecordError, which the app offers to set aside", () => {
	const dir = mkdtempSync(join(tmpdir(), "omo-store-"));
	writeFileSync(join(dir, "ledger.jsonl"), `${JSON.stringify({ kind: "ledger", at: "2026-01-01T00:00:00.000Z", v: 3, norm: 1 })}\n`);
	assert.throws(() => new Ledger(dir), (error) => error instanceof RecordError && /in format 3; this omo reads format 4/.test(error.message));
	setAside(dir);
	assert.equal(new Ledger(dir).events.length, 1);
});
