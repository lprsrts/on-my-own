// Settings and the store in a new temporary folder, however the test is run: never the person's own.
import "./isolate.ts";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { outsideTools } from "../src/guide-tools.ts";
import { Ledger } from "../src/ledger.ts";
import { Room } from "../src/room.ts";
import type { Candidate } from "../src/search.ts";
import { resolvePassage } from "../src/sources.ts";

const store = mkdtempSync(join(tmpdir(), "omo-outside-store-"));
const page = (n: number) =>
	`<!doctype html><html><head><title>Page ${n}</title></head><body><article><h1>Page ${n}</h1>
<p>The power converted in a resistor is the product of the voltage across it and the current through it.</p>
<p>This is page number ${n} of a test site about resistors and power.</p></article></body></html>`;

const text = (result: { content: Array<{ type: string; text?: string }> }) => result.content.map((c) => c.text ?? "").join("");

test("the guide can add only searched addresses, up to the person's limit per task, and each fetch is recorded", async () => {
	const server = createServer((req, res) => {
		res.setHeader("content-type", "text/html");
		res.end(page(Number(req.url?.match(/\d+/)?.[0] ?? 0)));
	}).listen(0);
	try {
		const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
		const root = mkdtempSync(join(tmpdir(), "omo-outside-"));
		const room = new Room(root, store);
		const ledger = new Ledger(root);
		const queries: Array<{ query: string; languages?: string[] }> = [];
		const candidates: Candidate[] = Array.from({ length: 5 }, (_, i) => i + 1).map((n) => ({
			title: `Page ${n}`,
			url: `${base}/p${n}.html`,
			kind: "html",
			provider: "wikipedia",
		}));
		const outside = {
			search: async (query: string, { languages }: { languages?: string[] }) => {
				queries.push({ query, languages });
				return candidates;
			},
			add: (url: string) => room.addWeb(url),
			onAdded: (added: Parameters<Parameters<typeof outsideTools>[0]["onAdded"]>[0]) => ledger.add({ kind: "fetched", ...added }),
		};
		let [search, add] = outsideTools(outside);
		const run = (tool: typeof search, params: Record<string, unknown>) => tool.execute("t", params);

		await assert.rejects(run(add, { url: `${base}/p1.html` }), /not returned/);
		const found = text(await run(search, { query: "resistor power", languages: ["de", "en"] }));
		assert.match(found, /p1\.html/);
		assert.deepEqual(queries, [{ query: "resistor power", languages: ["de", "en"] }]);
		await assert.rejects(run(add, { url: "http://127.0.0.1:1/other.html" }), /not returned/);

		const added = text(await run(add, { url: `${base}/p1.html` }));
		const view = /Reading copy: (\S+\.md)/.exec(added)?.[1];
		assert.ok(view);
		const passage = resolvePassage(room.dir, { file: view, startLine: 1, endLine: 3 });
		assert.match(readFileSync(passage.absPath, "utf8"), /product of the voltage/);

		await run(add, { url: `${base}/p2.html` });
		// The next task's tools add only what their own searches returned.
		[search, add] = outsideTools(outside);
		await assert.rejects(run(add, { url: `${base}/p3.html` }), /not returned/);
		await run(search, { query: "resistor power" });
		await run(add, { url: `${base}/p3.html` });

		// With a limit of one, a second add in the same task is refused and nothing is fetched.
		[search, add] = outsideTools(outside, 1);
		await run(search, { query: "resistor power" });
		await run(add, { url: `${base}/p4.html` });
		await assert.rejects(run(add, { url: `${base}/p5.html` }), /allows 1 added source per task/);

		const fetched = new Ledger(root).events.filter((e) => e.kind === "fetched");
		assert.equal(fetched.length, 4);
		assert.deepEqual(fetched[0], { kind: "fetched", at: fetched[0].at, url: `${base}/p1.html`, view, query: "resistor power", provider: "wikipedia" });
	} finally {
		server.close();
	}
});

test("a provider that fails is named to the guide, so it can tell an outage from no results", async () => {
	const tools = outsideTools(
		{
			search: async (_query, { onError }) => {
				onError?.("arxiv", new Error("HTTP 503 from export.arxiv.org"));
				onError?.("openalex", new Error("timed out"));
				return [];
			},
			add: async () => "unused.md",
			onAdded: () => {},
		},
	);
	const result = text(await tools[0].execute("t", { query: "resistor power" }));
	assert.equal(result, "No candidates found.\narxiv failed: HTTP 503 from export.arxiv.org\nopenalex failed: timed out");
});
