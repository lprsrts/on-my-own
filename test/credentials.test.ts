// Settings and the store in a new temporary folder, however the test is run: never the person's own.
import "./isolate.ts";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { lock } from "proper-lockfile";
import { FileCredentialStore } from "../src/credentials.ts";

const folder = () => mkdtempSync(join(tmpdir(), "omo-credentials-"));
const leftovers = (dir: string) => readdirSync(dir).filter((name) => name.endsWith(".tmp") || name.endsWith(".lock"));

test("reads an auth.json written in the old format, and never creates one by reading", async () => {
	const dir = folder();
	const path = join(dir, "auth.json");
	const store = new FileCredentialStore(path);
	assert.deepEqual(await store.list(), []);
	assert.equal(await store.read("openai"), undefined);
	assert.deepEqual(readdirSync(dir), []);
	const old = {
		openrouter: { type: "api_key", key: "sk-or-1" },
		"openai-codex": { type: "oauth", access: "a", refresh: "r", expires: 1700000000000, accountId: "acc" },
	};
	writeFileSync(path, JSON.stringify(old, null, 2));
	assert.deepEqual(await store.read("openrouter"), old.openrouter);
	assert.deepEqual(await store.read("openai-codex"), old["openai-codex"]);
	assert.deepEqual(await store.list(), [
		{ providerId: "openrouter", type: "api_key" },
		{ providerId: "openai-codex", type: "oauth" },
	]);
	const copy = await store.read("openrouter");
	if (copy?.type === "api_key") copy.key = "changed";
	assert.deepEqual(await store.read("openrouter"), old.openrouter);
});

test("an unreadable file is an error naming it", async () => {
	const path = join(folder(), "auth.json");
	writeFileSync(path, "{ not json");
	await assert.rejects(new FileCredentialStore(path).list(), (e: Error) => e.message.startsWith(`could not read ${path}: `));
	writeFileSync(path, "[]");
	await assert.rejects(new FileCredentialStore(path).read("x"), /not a JSON object/);
});

test("modify and delete write the old format, owner-only, through a renamed file", async () => {
	const dir = folder();
	const path = join(dir, "nested", "auth.json");
	const store = new FileCredentialStore(path);
	const key = { type: "api_key", key: "k" } as const;
	assert.deepEqual(await store.modify("a", async () => key), key);
	assert.deepEqual(
		await store.modify("b", async (current) => {
			assert.equal(current, undefined);
			return { type: "oauth", access: "x", refresh: "y", expires: 1 };
		}),
		{ type: "oauth", access: "x", refresh: "y", expires: 1 },
	);
	assert.deepEqual(await store.modify("a", async (current) => (assert.deepEqual(current, key), undefined)), key);
	const both = { a: key, b: { type: "oauth", access: "x", refresh: "y", expires: 1 } };
	assert.equal(readFileSync(path, "utf8"), JSON.stringify(both, null, 2));
	assert.equal(statSync(path).mode & 0o777, 0o600);
	assert.equal(statSync(join(dir, "nested")).mode & 0o777, 0o700);

	await store.delete("missing");
	await store.delete("b");
	assert.equal(readFileSync(path, "utf8"), JSON.stringify({ a: key }, null, 2));
	await assert.rejects(
		store.modify("a", async () => {
			throw new Error("no");
		}),
		/no/,
	);
	assert.equal(readFileSync(path, "utf8"), JSON.stringify({ a: key }, null, 2));
	assert.deepEqual(leftovers(join(dir, "nested")), []);
});

test("concurrent changes through two stores of one file all land", async () => {
	const dir = folder();
	const path = join(dir, "auth.json");
	const stores = [new FileCredentialStore(path), new FileCredentialStore(join(dir, ".", "auth.json"))];
	await Promise.all(
		Array.from({ length: 20 }, (_, i) =>
			stores[i % 2].modify(`p${i}`, async () => {
				await new Promise((resolve) => setTimeout(resolve, Math.random() * 5));
				return { type: "api_key", key: `k${i}` };
			}),
		),
	);
	const data = JSON.parse(readFileSync(path, "utf8"));
	assert.equal(Object.keys(data).length, 20);
	for (let i = 0; i < 20; i++) assert.deepEqual(data[`p${i}`], { type: "api_key", key: `k${i}` });
	assert.deepEqual(leftovers(dir), []);
});

// Each child adds to one counter ten times, slowly; a lost update would leave it short.
const CHILD = `
import { FileCredentialStore } from ${JSON.stringify(new URL("../src/credentials.ts", import.meta.url).href)};
const store = new FileCredentialStore(process.argv[1]);
for (let i = 0; i < 10; i++) {
	await store.modify("counter", async (current) => {
		const n = Number(current?.type === "api_key" ? current.key : 0);
		await new Promise((resolve) => setTimeout(resolve, 2));
		return { type: "api_key", key: String(n + 1) };
	});
	await store.modify(process.argv[2] + "-" + i, async () => ({ type: "api_key", key: "x" }));
}
`;

test("changes from several processes at once all land", async () => {
	const dir = folder();
	const path = join(dir, "auth.json");
	const run = promisify(execFile);
	await Promise.all(["a", "b", "c", "d"].map((name) => run(process.execPath, ["--input-type=module", "-e", CHILD, path, name])));
	const data = JSON.parse(readFileSync(path, "utf8"));
	assert.deepEqual(data.counter, { type: "api_key", key: "40" });
	assert.equal(Object.keys(data).length, 41);
	assert.deepEqual(leftovers(dir), []);
});

test("an abort rejects, before or while waiting for the lock", async () => {
	const dir = folder();
	const path = join(dir, "auth.json");
	const store = new FileCredentialStore(path);
	const aborted = AbortSignal.abort();
	await assert.rejects(store.read("a", { signal: aborted }), { name: "AbortError" });
	await assert.rejects(store.list({ signal: aborted }), { name: "AbortError" });
	await assert.rejects(store.modify("a", async () => ({ type: "api_key", key: "k" }), { signal: aborted }), { name: "AbortError" });
	await assert.rejects(store.delete("a", { signal: aborted }), { name: "AbortError" });

	// Another process holds the lock.
	const release = await lock(path, { realpath: false });
	const controller = new AbortController();
	const waiting = store.modify("a", async () => ({ type: "api_key", key: "k" }), { signal: controller.signal });
	setTimeout(() => controller.abort(), 50);
	await assert.rejects(waiting, { name: "AbortError" });
	await release();

	// A change of this process is under way.
	let started = () => {};
	const running = new Promise<void>((resolve) => (started = resolve));
	let finish = () => {};
	const first = store.modify(
		"b",
		() =>
			new Promise((resolve) => {
				finish = () => resolve({ type: "api_key", key: "1" });
				started();
			}),
	);
	await running;
	const second = new AbortController();
	const queued = store.modify("c", async () => ({ type: "api_key", key: "2" }), { signal: second.signal });
	second.abort();
	await assert.rejects(queued, { name: "AbortError" });
	finish();
	await first;
	assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { b: { type: "api_key", key: "1" } });
	assert.deepEqual(leftovers(dir), []);
});
