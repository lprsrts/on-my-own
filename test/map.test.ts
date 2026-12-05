// Settings and the store in a new temporary folder, however the test is run: never the person's own.
import "./isolate.ts";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Understanding } from "../src/graph.ts";
import { assumeReaderTool, offerPathsTool, type Proposal, searchMapTool, type Turn } from "../src/guide-tools.ts";
import { Ledger } from "../src/ledger.ts";
import { LocatorError } from "../src/sources.ts";
import { Catalog, type Ref } from "../src/units.ts";
import { MAPPING } from "./faux.ts";

function room(): string {
	const dir = mkdtempSync(join(tmpdir(), "omo-map-"));
	writeFileSync(
		join(dir, "e.md"),
		"# Spannung\n\nDie Spannung ist Energie pro Ladung.\n\nDer Widerstand ist Spannung durch Strom.\n\nÖl leitet kaum Strom.\n\nEin Volt ist ein Joule pro Coulomb.\n",
	);
	return dir;
}
const store = () => mkdtempSync(join(tmpdir(), "omo-map-store-"));

function at(catalog: Catalog, line: number): Ref {
	const snapped = catalog.snap({ file: "e.md", startLine: line, endLine: line });
	if (snapped instanceof LocatorError) throw snapped;
	return snapped.ref;
}

type Hit = {
	file: string;
	start_line: number;
	end_line: number;
	text: string;
	state: string;
	queries: number;
	needs: { file: string; start_line: number; end_line: number; agreement: number }[];
	restates: { file: string; start_line: number; end_line: number; agreement: number }[];
	elsewhere: number;
};
async function search(tool: ReturnType<typeof searchMapTool>, query: string): Promise<Hit[]> {
	const result = await tool.execute("t", { query });
	const text = (result.content[0] as { text: string }).text;
	return text.startsWith("{") ? text.split("\n").map((line) => JSON.parse(line) as Hit) : [];
}

// Passages in another folder: their units are in no view of this room.
const away: Ref = ["s_elsewhere:a1"];
const awayTwin: Ref = ["s_elsewhere:b1"];

function mapped(catalog: Catalog) {
	const [volt, resist, oil] = [at(catalog, 3), at(catalog, 5), at(catalog, 7)];
	const ledger = new Ledger(store());
	const understanding = new Understanding();
	ledger.onAdd = (event) => understanding.apply(event);
	const q1 = ledger.recordQuery("why does a wire resist current?");
	ledger.add({
		kind: "mapped",
		query: q1,
		paths: [resist, volt, oil],
		needs: [
			{ passage: resist, needs: volt },
			{ passage: resist, needs: away },
		],
		restates: [{ passage: volt, same: awayTwin }],
	});
	const q2 = ledger.recordQuery("what is resistance?");
	ledger.add({ kind: "mapped", query: q2, paths: [resist], needs: [{ passage: resist, needs: volt }] });
	ledger.recordRead(volt);
	ledger.recordRead(away);
	return { ledger, understanding, volt, resist, oil, q2 };
}

test("search_map finds mapped passages in this folder only, with their state, needs and agreement", async () => {
	const catalog = new Catalog(room());
	const { understanding, q2 } = mapped(catalog);
	const turn: Turn = { current: q2, shown: new Set() };
	const tool = searchMapTool(catalog, understanding, turn);

	const [hit] = await search(tool, "Widerstand");
	assert.deepEqual(hit, {
		file: "e.md",
		start_line: 5,
		end_line: 5,
		text: "Der Widerstand ist Spannung durch Strom.",
		state: "new",
		queries: 2,
		needs: [{ file: "e.md", start_line: 3, end_line: 3, agreement: 2 }],
		restates: [],
		elsewhere: 1,
	});
	// The person's own query words find a passage too, and nothing from the other folder is listed.
	const hits = await search(tool, "resistance");
	assert.ok(hits.length > 0 && hits.every((h) => h.file === "e.md"));
	const [volt] = await search(tool, "Energie Ladung");
	assert.deepEqual([volt.state, volt.restates, volt.elsewhere], ["walked", [], 1]);
	assert.deepEqual(await search(tool, "Kondensator"), []);
});

test("search_map matches a query typed without diacritics and tells a restatement from a read", async () => {
	const catalog = new Catalog(room());
	const { ledger, understanding, oil } = mapped(catalog);
	const q3 = ledger.recordQuery("does oil conduct?");
	ledger.add({ kind: "mapped", query: q3, paths: [oil], needs: [], restates: [{ passage: oil, same: away }] });
	const tool = searchMapTool(catalog, understanding, { current: q3, shown: new Set() });

	const [hit] = await search(tool, "Ol");
	assert.equal(hit.text, "Öl leitet kaum Strom.");
	// The passage in the other folder that restates it was read, so the step is held.
	assert.deepEqual([hit.state, hit.elsewhere], ["restated", 1]);
});

test("a link search_map showed in this turn is recorded as seen when the guide proposes it again", async () => {
	const catalog = new Catalog(room());
	const { understanding, q2 } = mapped(catalog);
	const turn: Turn = { current: q2, shown: new Set(), ...MAPPING };
	let got: Proposal | undefined;
	const offer = offerPathsTool(catalog, understanding, turn);
	const p = (line: number) => ({ file: "e.md", start_line: line, end_line: line });

	await search(searchMapTool(catalog, understanding, turn), "Widerstand");
	got = (await offer.execute("t", { paths: [{ ...p(5), needs: [p(3), p(9)] }] })).details;
	assert.deepEqual(got?.needs.map((n) => n.seen), [true, undefined]);
	// A wider passage that shares text with a shown link at both ends copies it too.
	got = (await offer.execute("t", { paths: [{ file: "e.md", start_line: 5, end_line: 7, needs: [p(3), p(9)] }] })).details;
	assert.deepEqual(got?.needs.map((n) => [n.passage.length, n.seen]), [[2, true], [2, undefined]]);
});

test("offer_paths records restatements and refuses one that shares lines or closes a circle", async () => {
	const catalog = new Catalog(room());
	const { understanding } = mapped(catalog);
	let got: Proposal | undefined;
	const offer = offerPathsTool(catalog, understanding, { shown: new Set(), ...MAPPING });
	const p = (line: number) => ({ file: "e.md", start_line: line, end_line: line });
	const call = async (params: Parameters<typeof offer.execute>[1]) => (got = (await offer.execute("t", params)).details);

	await assert.rejects(call({ paths: [{ ...p(5), restates: [p(3)] }] }), /e\.md:5-5 cannot restate e\.md:3-3/);
	await call({ paths: [{ ...p(9), restates: [p(3)] }] });
	assert.deepEqual([got?.paths.map((ref) => catalog.locate(ref)), got?.restates.map((r) => [catalog.locate(r.passage), catalog.locate(r.same)])], [
		[{ file: "e.md", startLine: 9, endLine: 9 }],
		[[{ file: "e.md", startLine: 9, endLine: 9 }, { file: "e.md", startLine: 3, endLine: 3 }]],
	]);
});

test("the guide is told only the last 30 queries, notes and judgements; another folder's passages by their source and start", () => {
	const catalog = new Catalog(room());
	const { ledger, understanding, volt } = mapped(catalog);
	ledger.add({ kind: "source", id: "s_elsewhere", fingerprint: "f", place: "https://example.org/volt", name: "_web/volt.md" });
	ledger.add({ kind: "unit", id: away[0], exact: `A volt is a joule per coulomb. ${"More. ".repeat(60)}`, prefix: "", suffix: "" });
	for (let i = 0; i < 35; i++) ledger.recordQuery(`query number ${i}`);
	// A read in another folder is not listed.
	ledger.recordRead(away);
	const note = ledger.recordNote("voltage is energy per charge");
	ledger.add({ kind: "judged", note, supports: [volt, away], opposes: [], missing: [], id: "j1" });
	ledger.add({ kind: "verdict", judgement: "j1", rejects: [] });

	const told = ledger.forGuide(catalog, understanding);
	assert.equal(told.match(/^(searched for|wrote in their own words|that note)/gm)?.length, 30);
	assert.doesNotMatch(told, /query number 6\n/);
	assert.match(told, /searched for: query number 7\n/);
	assert.match(told, /supported by e\.md:3-3, a passage of https:\/\/example\.org\/volt, outside this folder; contradicts none/);
	assert.doesNotMatch(told, /^read:/m);
	assert.match(told, /understood in sources outside this folder, which your tools cannot open \(the start of each passage\):\n {2}https:\/\/example\.org\/volt: "A volt is a joule per coulomb\. More\. [^"]{150,}\.\.\."$/);
});

test("offer_paths needs the guide's assumptions, then first shows what the person would see first, then records", async () => {
	const catalog = new Catalog(room());
	const { understanding, q2 } = mapped(catalog);
	const turn: Turn = { current: q2, shown: new Set(), outside: true };
	const offer = offerPathsTool(catalog, understanding, turn);
	const p = (line: number) => ({ file: "e.md", start_line: line, end_line: line });
	const text = (result: { content: { type: string; text?: string }[] }) => result.content.map((c) => c.text ?? "").join("");
	const map = { paths: [{ ...p(5), needs: [p(3)] }, p(7)] };

	await assert.rejects(offer.execute("t", map), /Call assume_reader first\./);
	await assumeReaderTool(turn).execute("t", { knows: [], lacks: [{ what: "Ohm's law", evidence: "assumed" }] });

	const preview = await offer.execute("t", map);
	assert.equal(preview.details, undefined);
	assert.equal(preview.terminate, undefined);
	const shown = text(preview);
	assert.match(shown, /^Not recorded yet\./);
	// Passages nothing in the map comes before, quoted, but not one waiting for another, nor one already walked through.
	assert.match(shown, /e\.md:7-7: "Öl leitet kaum Strom\."/);
	assert.doesNotMatch(shown, /e\.md:5-5/);
	assert.doesNotMatch(shown, /e\.md:3-3/);
	assert.match(shown, /You assumed they lack: Ohm's law\./);
	assert.match(shown, /or one you add/);

	const recorded = await offer.execute("t", map);
	assert.equal(recorded.terminate, true);
	// The paths named and the passage one of them needs.
	assert.equal(recorded.details?.paths.length, 3);
});
