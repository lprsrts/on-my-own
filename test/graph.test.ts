// Settings and the store in a new temporary folder, however the test is run: never the person's own.
import "./isolate.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { Understanding } from "../src/graph.ts";
import type { LedgerEvent } from "../src/ledger.ts";
import { type Ref, refKey } from "../src/units.ts";

// Passages are runs of unit ids; the source is the part before the colon.
const charge: Ref = ["s_01:c1", "s_01:c2"];
const voltage: Ref = ["s_02:v1"];
const ohm: Ref = ["s_03:o1", "s_03:o2"];
const power: Ref = ["s_03:p1"];

const day = (n: number) => new Date(Date.UTC(2026, 0, 1 + n));
const at = (n: number) => day(n).toISOString();
const ids = (refs: readonly Ref[]) => refs.map(refKey);
/** Links proposed under the query being worked on hold passages back, however few queries agree on them. */
const q1 = { current: "q1" };

function mapped(): LedgerEvent[] {
	return [
		{ kind: "query", at: at(0), id: "q1", text: "why does a resistor get hot" },
		{
			kind: "mapped",
			at: at(0),
			query: "q1",
			paths: [power, ohm, voltage, charge],
			needs: [
				{ passage: power, needs: ohm },
				{ passage: ohm, needs: voltage },
				{ passage: ohm, needs: charge },
			],
		},
	];
}
const read = (path: Ref, n: number): LedgerEvent => ({ kind: "read", at: at(n), path, query: "q1" });

test("only passages whose prerequisites are walked through are offered, and reading opens the next ones", () => {
	const u = Understanding.fromLedger(mapped());
	assert.deepEqual(ids(u.fringe([power], day(0), q1)).sort(), ids([charge, voltage]).sort());

	u.apply(read(voltage, 0));
	assert.deepEqual(ids(u.fringe([power], day(0), q1)), ids([charge]));

	u.apply(read(charge, 0));
	assert.deepEqual(ids(u.fringe([power], day(0), q1)), ids([ohm]));

	u.apply(read(ohm, 0));
	assert.deepEqual(ids(u.fringe([power], day(0), q1)), ids([power]));

	u.apply(read(power, 0));
	assert.deepEqual(u.fringe([power], day(0), q1), []);
});

test("a link that would make a circle is refused", () => {
	const u = Understanding.fromLedger(mapped());
	assert.equal(u.check({ needs: [{ passage: charge, needs: power }] }).needs.length, 1);
	assert.deepEqual(u.check({ needs: [{ passage: power, needs: charge }] }).needs, []);
	// Two links that are each fine but circular together.
	const fresh = new Understanding();
	assert.equal(fresh.check({ needs: [{ passage: ohm, needs: power }, { passage: power, needs: ohm }] }).needs.length, 1);
});

test("reading a wider span walks through the passages inside it", () => {
	const u = Understanding.fromLedger(mapped());
	u.apply(read(["s_03:h", ...ohm, ...power], 0));
	assert.equal(u.state(ohm, day(0)), "walked");
	assert.equal(u.covered(power, day(0)), true);
	assert.equal(u.covered(voltage, day(0)), false);
});

test("reading is walking: it opens the next steps for good, and it is not understanding", () => {
	const u = Understanding.fromLedger([...mapped(), read(voltage, 0), read(charge, 0)]);
	assert.equal(u.understands(voltage, day(0)), false);
	assert.equal(u.state(voltage, day(400)), "walked");
	assert.deepEqual(ids(u.fringe([power], day(400), q1)), ids([ohm]));
	const c = u.counts(day(400));
	assert.deepEqual([c.walked, c.understood, c.faded], [2, 0, 0]);
});

test("a note becomes a claim that addresses the query and is informed by what was read", () => {
	const u = Understanding.fromLedger([
		...mapped(),
		read(voltage, 0),
		{ kind: "note", at: at(0), id: "n0", text: "voltage is energy per charge", query: "q1" },
	]);
	const claim = u.graph.findNode((_key, attrs) => attrs.type === "claim");
	assert.ok(claim);
	const out = u.graph.mapOutEdges(claim, (_e, attrs, _s, target) => `${attrs.type}>${target}`);
	const incoming = u.graph.mapInEdges(claim, (_e, attrs, source) => `${source}>${attrs.type}`);
	assert.deepEqual(out, ["addresses>query:q1"]);
	assert.deepEqual(incoming, [`passage:${refKey(voltage)}>informs`]);
});

const note = (id: string, n: number, text = "a note"): LedgerEvent => ({ kind: "note", at: at(n), id, text, query: "q1" });
/** A judgement of note n1 and the person's verdict on it: they keep all of it unless rejects says otherwise. */
const judged = (n: number, j: { supports?: Ref[]; opposes?: Ref[]; missing?: Ref[] }, rejects: Ref[] | "all" = [], id = "j1"): LedgerEvent[] => {
	const judgement = { kind: "judged" as const, at: at(n), id, note: "n1", supports: j.supports ?? [], opposes: j.opposes ?? [], missing: j.missing ?? [] };
	const all = [...judgement.supports, ...judgement.opposes, ...judgement.missing];
	return [judgement, { kind: "verdict", at: at(n), judgement: id, rejects: rejects === "all" ? all : rejects }];
};

test("a judged note adds supports and opposes edges, and a missing passage informs the query", () => {
	const u = Understanding.fromLedger([
		...mapped(),
		read(voltage, 0),
		note("n1", 0),
		...judged(0, { supports: [voltage], opposes: [charge], missing: [["s_04:m1"]] }),
	]);
	const claim = u.graph.findNode((_key, attrs) => attrs.type === "claim");
	assert.ok(claim);
	const incoming = u.graph.mapInEdges(claim, (_e, attrs, source) => `${source}>${attrs.type}`).sort();
	assert.deepEqual(incoming, [
		`passage:${refKey(charge)}>opposes`,
		`passage:${refKey(voltage)}>informs`,
		`passage:${refKey(voltage)}>supports`,
	]);
	const missingKey = "passage:s_04:m1";
	assert.deepEqual(
		u.graph.mapOutEdges(missingKey, (_e, attrs, _s, target) => `${attrs.type}>${target}`).sort(),
		["from>source:s_04", "informs>query:q1"],
	);
	assert.equal(u.counts(day(0)).judged, 1);
});

test("a note whose support the person accepted is understanding; it fades, is offered again, and reading it walks it", () => {
	const u = Understanding.fromLedger([...mapped(), read(charge, 0), note("n1", 0), ...judged(0, { supports: [voltage] })]);
	assert.equal(u.state(voltage, day(0)), "understood");
	assert.equal(u.state(charge, day(0)), "walked");
	const c = u.counts(day(0));
	assert.deepEqual([c.understood, c.walked], [1, 1]);
	// Understanding fades; walking does not cover a passage understood before and faded since.
	assert.equal(u.state(voltage, day(30)), "understood");
	assert.equal(u.state(voltage, day(100)), "faded");
	assert.deepEqual(ids(u.fringe([power], day(100), q1)), ids([voltage]));
	u.apply(read(voltage, 100));
	assert.equal(u.state(voltage, day(100)), "walked");
	assert.deepEqual(ids(u.fringe([power], day(100), q1)), ids([ohm]));
});

test("a judgement the person rejected changes nothing", () => {
	const u = Understanding.fromLedger([...mapped(), read(charge, 0), note("n1", 0), ...judged(0, { supports: [voltage], opposes: [charge] }, "all")]);
	assert.equal(u.state(voltage, day(0)), "new");
	assert.equal(u.state(charge, day(0)), "walked");
	assert.equal(u.counts(day(0)).judged, 0);
	const claim = u.graph.findNode((_key, attrs) => attrs.type === "claim")!;
	assert.ok(!u.graph.someInEdge(claim, (_e, attrs) => attrs.type === "supports" || attrs.type === "opposes"));
});

test("only the passages the person keeps count, and nothing counts before they answer", () => {
	const events = [...mapped(), note("n1", 0), ...judged(0, { supports: [voltage, charge] }, [charge])];
	const u = Understanding.fromLedger(events);
	assert.equal(u.state(voltage, day(0)), "understood");
	assert.equal(u.state(charge, day(0)), "new");
	const unanswered = Understanding.fromLedger(events.slice(0, -1));
	assert.equal(unanswered.state(voltage, day(0)), "new");
	assert.equal(unanswered.counts(day(0)).judged, 0);
});

test("a later verdict replaces the earlier one as if it had been given then", () => {
	const u = Understanding.fromLedger([...mapped(), note("n1", 0), ...judged(0, { supports: [voltage], opposes: [charge] })]);
	assert.equal(u.state(charge, day(0)), "contradicted");
	// Taken back days later: the contradiction is gone and the support stays, from day 0.
	u.apply({ kind: "verdict", at: at(5), judgement: "j1", rejects: [charge] });
	assert.equal(u.state(charge, day(5)), "new");
	assert.equal(u.state(voltage, day(30)), "understood");
	assert.equal(u.state(voltage, day(100)), "faded");
	// The same record read afresh gives the same graph.
	const again = Understanding.fromLedger([...mapped(), note("n1", 0), ...judged(0, { supports: [voltage], opposes: [charge] }), { kind: "verdict", at: at(5), judgement: "j1", rejects: [charge] }]);
	assert.deepEqual(again.counts(day(5)), u.counts(day(5)));
	u.apply({ kind: "verdict", at: at(6), judgement: "j1", rejects: [voltage, charge] });
	assert.equal(u.state(voltage, day(6)), "new");
	assert.equal(u.counts(day(6)).judged, 0);
});

test("a passage the person says they know is understood once they keep the judgement, and the steps under it are not offered", () => {
	const u = Understanding.fromLedger([
		...mapped(),
		{ kind: "note", at: at(0), id: "n1", text: "Ohm: V = IR", query: "q1", about: ohm },
		...judged(0, { supports: [ohm] }),
	]);
	const claim = u.graph.findNode((_key, attrs) => attrs.type === "claim")!;
	assert.ok(u.graph.mapInEdges(claim, (_e, attrs, source) => `${source}>${attrs.type}`).includes(`passage:${refKey(ohm)}>informs`));
	// ohm needs voltage and charge, but it is understood: power is next, and nothing below ohm is offered.
	assert.deepEqual(ids(u.fringe([power], day(0), q1)), ids([power]));
});

test("a supported passage that was never read is understood", () => {
	const u = Understanding.fromLedger([...mapped(), note("n1", 0), ...judged(0, { supports: [charge] })]);
	assert.equal(u.state(charge, day(0)), "understood");
});

test("a passage the note contradicts is offered again until it is read again", () => {
	const u = Understanding.fromLedger([
		...mapped(),
		read(["s_02:h", ...voltage, "s_02:x"], 0),
		read(charge, 0),
		note("n1", 1),
		...judged(1, { opposes: [voltage] }),
	]);
	// The wider read does not keep the contradicted lines covered.
	assert.equal(u.state(voltage, day(1)), "contradicted");
	assert.deepEqual(ids(u.fringe([power], day(1), q1)), ids([voltage]));
	// The wider read holds a contradicted unit too.
	assert.equal(u.counts(day(1)).contradicted, 2);

	u.apply(read(voltage, 2));
	assert.equal(u.state(voltage, day(2)), "walked");
	assert.equal(u.understands(voltage, day(2)), false);
});

test("a judgement of a note that is not in the record is ignored", () => {
	const u = Understanding.fromLedger([...mapped(), read(voltage, 0), note("other", 0), ...judged(0, { opposes: [voltage] })]);
	assert.equal(u.state(voltage, day(0)), "walked");
});

test("a note informs the query it names, even when another query was asked in between", () => {
	const u = Understanding.fromLedger([
		...mapped(),
		read(voltage, 0),
		// Another omo, on another folder, asked this meanwhile.
		{ kind: "query", at: at(0), id: "q2", text: "what is a coulomb" },
		{ kind: "note", at: at(1), id: "n1", text: "a note", query: "q1" },
	]);
	const claim = u.graph.findNode((_key, attrs) => attrs.type === "claim")!;
	assert.deepEqual(u.graph.mapOutEdges(claim, (_e, attrs, _s, target) => `${attrs.type}>${target}`), ["addresses>query:q1"]);
	assert.deepEqual(u.graph.mapInEdges(claim, (_e, attrs, source) => `${source}>${attrs.type}`), [`passage:${refKey(voltage)}>informs`]);
});

test("a prerequisite with no text in this folder does not hold back the passages that need it", () => {
	const u = Understanding.fromLedger(mapped());
	const here = (ref: Ref) => !ref[0].startsWith("s_01:");
	// charge is in another folder: ohm waits only for voltage, and charge itself is not offered.
	assert.deepEqual(ids(u.fringe([power], day(0), { ...q1, available: here })), ids([voltage]));
	u.apply(read(voltage, 0));
	assert.deepEqual(ids(u.fringe([power], day(0), { ...q1, available: here })), ids([ohm]));
});

test("an alias moves what was recorded under an edited unit's old id to its new one", () => {
	const u = Understanding.fromLedger([...mapped(), read(["s_02:old"], 0)], new Map([["s_02:old", "s_02:v1"]]));
	assert.equal(u.covered(voltage, day(0)), true);
	assert.equal(u.covered(["s_02:old"], day(0)), true);
});

test("passages that build on what is held are offered first, strongest connection first, cold starts last", () => {
	const cold: Ref = ["s_04:a"];
	const both: Ref = ["s_05:a"];
	const u = Understanding.fromLedger([
		{ kind: "query", at: at(0), id: "q1", text: "what heats a resistor" },
		{
			kind: "mapped",
			at: at(0),
			query: "q1",
			paths: [cold, ohm, power, both],
			needs: [
				{ passage: ohm, needs: voltage },
				{ passage: power, needs: charge },
				{ passage: both, needs: voltage },
				{ passage: both, needs: charge },
			],
		},
		read(voltage, 0),
		note("n1", 0),
		...judged(0, { supports: [charge] }),
	]);
	// both: walked + understood; power: understood; ohm: walked; cold: nothing it builds on.
	assert.deepEqual(ids(u.fringe([cold, ohm, power, both], day(0), q1)), ids([both, power, ohm, cold]));
});

test("the circle check visits each passage once, even through many diamond-shaped paths", { timeout: 5000 }, () => {
	// 40 layers of two passages, each needing both below it: 2^40 paths from the bottom to the top.
	const layer = (i: number): Ref[] => [0, 1].map((j) => [`s_l:${i * 2 + j}`]);
	const layers = Array.from({ length: 40 }, (_, i) => layer(i));
	const elsewhere: Ref = ["s_o:1"];
	const needs = layers.slice(1).flatMap((above, i) => above.flatMap((passage) => layers[i].map((below) => ({ passage, needs: below }))));
	const u = Understanding.fromLedger([{ kind: "mapped", at: at(0), paths: [...layers.flat(), elsewhere], needs }]);
	const bottom = layers[0][0];
	const top = layers[layers.length - 1][1];
	assert.deepEqual(u.check({ needs: [{ passage: bottom, needs: elsewhere }] }).needs, []);
	assert.equal(u.check({ needs: [{ passage: bottom, needs: top }] }).needs.length, 1);
});

const query = (id: string, n: number): LedgerEvent => ({ kind: "query", at: at(n), id, text: `query ${id}` });
const map = (n: number, query: string, needs: { passage: Ref; needs: Ref; seen?: true }[], restates: { passage: Ref; same: Ref }[] = []): LedgerEvent => ({
	kind: "mapped",
	at: at(n),
	query,
	paths: needs.map((need) => need.passage),
	needs,
	restates,
});

test("agreement counts the distinct queries a link was proposed under, and a link shown first is marked seen", () => {
	const u = Understanding.fromLedger([
		query("q1", 0),
		map(0, "q1", [{ passage: power, needs: ohm }]),
		map(0, "q1", [{ passage: power, needs: ohm }]),
	]);
	assert.equal(u.linksOf(power).needs[0].agreement, 1);
	u.apply(query("q2", 1));
	u.apply(map(1, "q2", [{ passage: power, needs: ohm, seen: true }]));
	assert.deepEqual(u.linksOf(power).needs, [{ ref: ohm, agreement: 2 }]);
	const edge = u.graph.findEdge((_e, attrs) => attrs.type === "needs")!;
	assert.deepEqual(u.graph.getEdgeAttributes(edge).proposals?.map((p) => [p.query, p.seen]), [["q1", undefined], ["q1", undefined], ["q2", true]]);
	assert.equal(u.counts(day(1)).strongNeeds, 1);
});

test("links agree when their passages share text at both ends, so agreement grows over slightly different spans", () => {
	const wider: Ref = ["s_03:p1", "s_03:p2"];
	const part: Ref = ["s_03:o2"];
	const u = Understanding.fromLedger([
		query("q1", 0),
		map(0, "q1", [{ passage: power, needs: ohm }]),
		query("q2", 1),
		map(1, "q2", [{ passage: wider, needs: part }]),
	]);
	assert.deepEqual(u.linksOf(power).needs, [{ ref: ohm, agreement: 2 }]);
	assert.deepEqual(u.linksOf(wider).needs, [{ ref: part, agreement: 2 }]);
	assert.equal(u.counts(day(1)).strongNeeds, 2);
	// Passages stay exact nodes; the strong link gates under any query.
	assert.equal(u.passages().length, 4);
	assert.deepEqual(ids(u.fringe([power], day(1), { current: "q3" })), ids([ohm]));

	// Sharing text at one end only is not agreement.
	const apart = Understanding.fromLedger([
		query("q1", 0),
		map(0, "q1", [{ passage: power, needs: ohm }]),
		query("q2", 1),
		map(1, "q2", [{ passage: power, needs: voltage }]),
		map(1, "q2", [{ passage: ["s_03:p2"], needs: ohm }]),
	]);
	assert.deepEqual(apart.linksOf(power).needs.map((n) => n.agreement), [1, 1]);
	assert.equal(apart.counts(day(1)).strongNeeds, 0);
	assert.deepEqual(ids(apart.fringe([power], day(1), { current: "q3" })), ids([power]));
});

test("a weak link from another query does not hold a passage back; under its own query or once strong it does", () => {
	const u = Understanding.fromLedger([query("q1", 0), map(0, "q1", [{ passage: power, needs: ohm }]), query("q2", 1)]);
	assert.deepEqual(ids(u.fringe([power], day(1), { current: "q2" })), ids([power]));
	assert.deepEqual(ids(u.fringe([power], day(1), { current: "q1" })), ids([ohm]));
	u.apply(map(1, "q2", [{ passage: power, needs: ohm }]));
	assert.deepEqual(ids(u.fringe([power], day(1), { current: "q3" })), ids([ohm]));
	assert.deepEqual(ids(u.fringe([power], day(1))), ids([ohm]));
});

// ohm2: Ohm's law as another source states it.
const ohm2: Ref = ["s_09:o"];

test("restatements agree over overlapping spans either way round", () => {
	const twin: Ref = ["s_09:o", "s_09:x"];
	const u = Understanding.fromLedger([
		query("q1", 0),
		map(0, "q1", [], [{ passage: ohm, same: ohm2 }]),
		query("q2", 1),
		map(1, "q2", [], [{ passage: twin, same: ["s_03:o2"] }]),
		read(ohm, 1),
	]);
	assert.deepEqual(u.linksOf(ohm2).restates, [{ ref: ohm, agreement: 2 }]);
	assert.equal(u.state(ohm2, day(1), "q3"), "restated");

	const apart = Understanding.fromLedger([
		query("q1", 0),
		map(0, "q1", [], [{ passage: ohm, same: ohm2 }]),
		query("q2", 1),
		map(1, "q2", [], [{ passage: twin, same: voltage }]),
		read(ohm, 1),
	]);
	assert.deepEqual(apart.linksOf(ohm2).restates, [{ ref: ohm, agreement: 1 }]);
	assert.equal(apart.state(ohm2, day(1), "q3"), "new");
});

test("walking one passage of a restatement covers the step, but not the other passage itself", () => {
	const u = Understanding.fromLedger([
		query("q1", 0),
		map(0, "q1", [{ passage: power, needs: ohm2 }], [{ passage: ohm2, same: ohm }]),
		read(ohm, 0),
	]);
	assert.deepEqual(ids(u.fringe([power], day(0), q1)), ids([power]));
	assert.equal(u.covered(ohm2, day(0)), false);
	assert.equal(u.state(ohm2, day(0), "q1"), "restated");
	// Under another query the single proposal is weak: the restatement no longer joins them, nor does the need gate.
	assert.equal(u.state(ohm2, day(0), "q2"), "new");
	assert.equal(u.counts(day(0)).restates, 1);
});

test("one passage is offered per restatement, after what any of them needs, one in the folder over one that is not", () => {
	const twins = Understanding.fromLedger([query("q1", 0), map(0, "q1", [], [{ passage: ohm, same: ohm2 }])]);
	assert.equal(twins.fringe([ohm, ohm2], day(0), q1).length, 1);

	// ohm2 states what ohm states, so it waits for voltage, which ohm needs, too.
	const blocked = Understanding.fromLedger([query("q1", 0), map(0, "q1", [{ passage: ohm, needs: voltage }], [{ passage: ohm, same: ohm2 }])]);
	assert.deepEqual(ids(blocked.fringe([ohm], day(0), q1)), ids([voltage]));
	assert.deepEqual(ids(blocked.fringe([ohm2], day(0), q1)), ids([voltage]));
	blocked.apply({ kind: "read", at: at(1), path: voltage });
	assert.deepEqual(ids(blocked.fringe([ohm], day(1), q1)), ids([ohm]));

	const here = (ref: Ref) => !ref[0].startsWith("s_09:");
	assert.deepEqual(ids(twins.fringe([ohm2], day(0), { ...q1, available: here })), ids([ohm]));
});

test("links that would make a circle are refused, counting passages that restate each other as one", () => {
	const u = Understanding.fromLedger([query("q1", 0), map(0, "q1", [{ passage: power, needs: ohm2 }], [{ passage: ohm2, same: ohm }])]);
	// A needs link inside one step.
	assert.equal(u.check({ needs: [{ passage: ohm, needs: ohm2 }] }).needs.length, 1);
	// power needs ohm's step through ohm2, so ohm cannot need power.
	assert.equal(u.check({ needs: [{ passage: ohm, needs: power }] }).needs.length, 1);
	// Nor can power state the same idea as a passage it needs.
	assert.equal(u.check({ restates: [{ passage: power, same: ohm }] }).restates.length, 1);
	// Passages that share text are not restatements of each other.
	assert.equal(u.check({ restates: [{ passage: ohm, same: ["s_03:o2", "s_03:o3"] }] }).restates.length, 1);
	assert.deepEqual(u.check({ restates: [{ passage: voltage, same: charge }] }), { needs: [], restates: [] });
});

test("a circle written by two omo processes at once is skipped when the record is read", () => {
	const u = Understanding.fromLedger([
		query("q1", 0),
		map(0, "q1", [{ passage: power, needs: ohm }]),
		map(0, "q1", [{ passage: ohm, needs: power }]),
		map(0, "q1", [], [{ passage: power, same: ohm }]),
	]);
	const c = u.counts(day(0));
	assert.deepEqual([c.needs, c.restates], [1, 0]);
	assert.deepEqual(ids(u.fringe([power], day(0), q1)), ids([ohm]));
});

test("a note or read that names no query belongs to none, even after a query was asked", () => {
	const u = Understanding.fromLedger([
		...mapped(),
		{ kind: "read", at: at(0), path: voltage },
		{ kind: "note", at: at(1), id: "n1", text: "asked about elsewhere" },
	]);
	const claim = u.graph.findNode((_key, attrs) => attrs.type === "claim")!;
	assert.equal(u.graph.outDegree(claim), 0);
	// Reads made before any query was asked inform notes written then.
	assert.deepEqual(u.graph.mapInEdges(claim, (_e, attrs, source) => `${source}>${attrs.type}`), [`passage:${refKey(voltage)}>informs`]);
});

test("checking links leaves the links already recorded as they were", () => {
	const u = Understanding.fromLedger(mapped());
	const edge = u.graph.findEdge(`passage:${refKey(ohm)}`, `passage:${refKey(power)}`, (_e, attrs) => attrs.type === "needs")!;
	u.check({ needs: [{ passage: power, needs: ohm }] });
	u.check({ needs: [{ passage: power, needs: ohm }] });
	assert.equal(u.graph.getEdgeAttributes(edge).proposals?.length, 1);
	// So one link proposed once under q1 still does not hold passages back under another query.
	assert.deepEqual(ids(u.fringe([power], day(0), { current: "q9" })), ids([power]));
});

test("nothing is offered on the way to a passage that is not in this folder", () => {
	const x: Ref = ["s_07:x"];
	const u = Understanding.fromLedger([query("q1", 0), map(0, "q1", [{ passage: power, needs: ohm }, { passage: ohm, needs: x }])]);
	const here = (ref: Ref) => refKey(ref) !== refKey(ohm);
	assert.deepEqual(ids(u.fringe([power], day(0), { ...q1, available: here })), ids([power]));
});
