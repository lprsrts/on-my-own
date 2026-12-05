// Settings and the store in a new temporary folder, however the test is run: never the person's own.
import "./isolate.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { queryTree, startTui, trailLine } from "../src/tui.ts";
import { type Ref, refKey } from "../src/units.ts";
import { FakeTerminal } from "./fake-terminal.ts";
import { calls, fauxSession, offer, passage } from "./faux.ts";

const series = passage("series.md", "In a series circuit, the current that flows through each");
const voltageLaw = passage("kirchhoff.md", "Kirchhoff's second law");
const ohm = passage("ohm.md", "**Ohm's law** states that");

async function open() {
	const made = await fauxSession();
	const ref = (p: typeof series) => (made.workspace.catalog.snap({ file: p.file, startLine: p.start_line, endLine: p.end_line }) as { ref: Ref }).ref;
	return { ...made, refs: { series: ref(series), voltageLaw: ref(voltageLaw), ohm: ref(ohm) } };
}
const keys = (items: { ref: Ref }[]) => items.map((p) => refKey(p.ref)).sort();

test("a query typed while another has passages left is a detour of it, told to the guide; reading it through goes back", async () => {
	const { workspace, session, faux, refs } = await open();
	const { ledger } = workspace;
	const main = session.recordMap("Why do series resistors add?", { paths: [refs.series, refs.voltageLaw, refs.ohm], needs: [{ passage: refs.series, needs: refs.voltageLaw }], restates: [] });
	session.read(refs.ohm);

	let prompt = "";
	faux.setResponses([
		(context) => {
			prompt = JSON.stringify(context.messages);
			return calls(...offer({ paths: [voltageLaw] }));
		},
	]);
	const detour = await session.search("What is a volt?");
	assert.equal(ledger.query(detour.queryId)?.parent, main.queryId);
	assert.deepEqual(ledger.trail(detour.queryId).map((q) => q.text), ["Why do series resistors add?", "What is a volt?"]);
	// The guide is told where the person was going, and what they read last on the way.
	assert.ok(prompt.includes(String.raw`This is a detour: they typed it on their way to \"Why do series resistors add?\", right after reading ohm.md:`));
	assert.ok(ledger.forGuide(workspace.catalog).includes("searched for: What is a volt?, a detour on their way to: Why do series resistors add?"));
	// Its passage is on the main query's map too: also on the way back.
	assert.deepEqual(detour.paths.map((p) => [refKey(p.ref), p.back]), [[refKey(refs.voltageLaw), true]]);

	// Read through, the detour is done: the main query is current again, with what reading opened.
	const after = session.read(refs.voltageLaw);
	assert.equal(ledger.currentQuery()?.id, main.queryId);
	assert.deepEqual(keys(after), [refKey(refs.series)]);
	assert.equal(after[0].back, undefined);
	assert.deepEqual(queryTree(ledger.history()).map((v) => [v.visit.query.text, v.depth]), [["Why do series resistors add?", 0], ["What is a volt?", 1]]);
	await session.dispose();
});

test("/back leaves a detour unfinished; words typed before keep their place; a detour that finds nothing goes back at once", async () => {
	const { workspace, session, refs } = await open();
	const { ledger } = workspace;
	const main = session.recordMap("main", { paths: [refs.voltageLaw, refs.ohm], needs: [], restates: [] });
	const side = session.recordMap("side", { paths: [refs.ohm, refs.series], needs: [], restates: [] });
	assert.equal(ledger.query(side.queryId)?.parent, main.queryId);

	assert.deepEqual(keys(session.back()), keys([{ ref: refs.voltageLaw }, { ref: refs.ohm }]));
	assert.equal(ledger.currentQuery()?.id, main.queryId);
	assert.equal(session.left(side.queryId), 2);
	assert.throws(() => session.back(), /not on a detour/);

	// Typed again, a query keeps the parent it was first typed under; the main query's words are the main query.
	assert.equal(session.recordMap("Side", { paths: [refs.ohm, refs.series], needs: [], restates: [] }).queryId, side.queryId);
	assert.equal(ledger.currentQuery()?.parent, main.queryId);
	assert.equal(session.recordMap("main", { paths: [refs.voltageLaw, refs.ohm], needs: [], restates: [] }).queryId, main.queryId);
	assert.equal(ledger.currentQuery()?.parent, undefined);

	// A detour whose map is empty is done as soon as it is mapped.
	const empty = session.recordMap("nothing here", { paths: [], needs: [], restates: [] });
	assert.equal(ledger.query(empty.queryId)?.parent, main.queryId);
	assert.equal(ledger.currentQuery()?.id, main.queryId);
	assert.deepEqual(keys(empty.paths), keys([{ ref: refs.voltageLaw }, { ref: refs.ohm }]));

	// With nothing left to read, new words begin a query of their own.
	session.read(refs.voltageLaw);
	session.read(refs.ohm);
	const next = session.recordMap("next", { paths: [refs.series], needs: [], restates: [] });
	assert.equal(ledger.query(next.queryId)?.parent, undefined);
	assert.equal(session.left(side.queryId), 1);
	// Latest first at every level; the main query's detours sit under it.
	assert.deepEqual(queryTree(ledger.history()).map((v) => `${v.depth} ${v.visit.query.text}`), ["0 next", "0 main", "1 nothing here", "1 Side"]);
	await session.dispose();
});

test("on screen: a detour is named and marked, finishing it goes back, /back leaves one, /history shows the tree", async () => {
	const { session, faux } = await open();
	faux.setResponses([
		calls(...offer({ paths: [{ ...series, needs: [voltageLaw] }, voltageLaw, ohm] })),
		calls(...offer({ paths: [voltageLaw] })),
		calls(...offer({ paths: [ohm, series] })),
	]);
	const terminal = new FakeTerminal();
	const { tui, idle } = startTui({ screen: "inline", session, onQuit: () => {}, terminal });
	const screen = () => stripTerminalSequences(tui.render(110).join("\n"));
	const settle = async () => {
		await new Promise((r) => setTimeout(r, 30));
		await idle();
	};
	const enter = async (text: string) => {
		for (const ch of text) terminal.type(ch);
		terminal.type("\r");
		await settle();
	};

	await enter("Why do series resistors add?");
	terminal.type("\x1b"); // from the path list to the prompt
	await enter("what is a volt?");
	let shown = screen();
	assert.match(shown, /a detour from: Why do series resistors add\? · \/back returns/);
	assert.match(shown, /1 passage found · 1 to read now · ↩ also on the way back/);
	assert.match(shown, /Why do series resistors add\? › what is a volt\?/);
	assert.match(shown, /↩ kirchhoff\.md/);

	terminal.type("\r"); // read it
	await settle();
	shown = screen();
	assert.match(shown, /back to: Why do series resistors add\? · what is a volt\? done/);
	assert.doesNotMatch(shown.split("back to:").at(-1)!, /›/);

	terminal.type("\x1b");
	await enter("what is an ohm?");
	terminal.type("\x1b");
	await enter("/back");
	assert.match(screen(), /back to: Why do series resistors add\? · what is an ohm\? left unfinished/);

	await enter("/history");
	shown = screen();
	assert.match(shown, /Why do series resistors add\? · 0 read, 0 notes · 2 to read · now/);
	assert.match(shown, / ↳ what is an ohm\? · 0 read, 0 notes · 2 to read/);
	assert.match(shown, / ↳ what is a volt\? · 1 read, 0 notes {2,}\n/);
	assert.ok(shown.indexOf("what is an ohm?") < shown.lastIndexOf("what is a volt?"));
	tui.stop();
	await session.dispose();
});

test("the way to a detour fits one line, each query cut to a fair share, a short one giving the rest to the others", () => {
	assert.equal(trailLine(["series resistors", "Zustandsbegriff"], 80), "series resistors › Zustandsbegriff");
	const line = trailLine(["I have an exam on circuits next week, why does the current stay the same", "short", "is voltage like height for a ball, energy per kilo"], 60);
	assert.ok(line.length <= 60, line);
	assert.equal(line, "I have an exam on circ... › short › is voltage like heigh...");
});
