import assert from "node:assert/strict";
import { test } from "node:test";
import { getCapabilities, setCapabilities, stripTerminalSequences, type TuiAltScreen } from "@earendil-works/pi-tui";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import * as mupdf from "mupdf";
import { readConfig } from "../src/config.ts";
import { openWorkspace } from "../src/session.ts";
import { screenOf, startTui } from "../src/tui.ts";
import type { Ref } from "../src/units.ts";
import { FakeTerminal } from "./fake-terminal.ts";
import { fauxSession, passage, temp } from "./faux.ts";

const voltageLaw = passage("kirchhoff.md", "Kirchhoff's second law");
const ohm = passage("ohm.md", "**Ohm's law** states that");

/** A folder with a long record: twelve queries, a detour gone back from, passages read and a note. */
async function longRecord() {
	const made = await fauxSession();
	const { workspace, session } = made;
	const ref = (p: typeof ohm) => (workspace.catalog.snap({ file: p.file, startLine: p.start_line, endLine: p.end_line }) as { ref: Ref }).ref;
	for (let i = 1; i <= 11; i++) session.recordMap(`query ${i}`, { paths: [], needs: [], restates: [] });
	session.recordMap("why do voltages add?", { paths: [ref(voltageLaw), ref(ohm)], needs: [], restates: [] });
	session.recordMap("what is ohm's law?", { paths: [ref(ohm)], needs: [], restates: [] });
	session.read(ref(ohm));
	workspace.ledger.recordNote("Current is proportional to voltage.");
	return made;
}

function open(session: Awaited<ReturnType<typeof fauxSession>>["session"], o: { onSwitch?: (s: "fullscreen" | "inline") => void } = {}) {
	const terminal = new FakeTerminal();
	terminal.columns = 100;
	terminal.rows = 24;
	const { tui } = startTui({ screen: "fullscreen", session, onQuit: () => {}, terminal, ...o });
	const frame = () => {
		(tui as unknown as { renderNow(): void }).renderNow();
		return (tui as unknown as TuiAltScreen).getScreenLines().map((l) => stripTerminalSequences(l).trimEnd());
	};
	return { tui, terminal, frame };
}

test("fullscreen is the default; config.json can ask for inline", () => {
	assert.equal(screenOf({}), "fullscreen");
	assert.equal(screenOf({ screen: "fullscreen" }), "fullscreen");
	assert.equal(screenOf({ screen: "inline" }), "inline");
	assert.equal(screenOf({ screen: "something else" }), "fullscreen");
});

test("fullscreen opens with the whole record, passages in full, under a fixed header and above a fixed prompt", async () => {
	const { session } = await longRecord();
	const { tui, terminal, frame } = open(session);
	assert.equal(tui.mode, "fullscreen");
	let lines = frame();
	assert.equal(lines.length, 24);
	assert.match(lines[0], /^ omo · .* · 4 sources$/);
	assert.match(lines.at(-1)!, /outside off/);
	assert.ok(lines.some((l) => /── query/.test(l)));
	// The end of the record is in view: the passage read, as it was shown, then the note, and the detour gone back from.
	const shown = lines.join("\n");
	assert.match(shown, /ohm\.md:3/);
	assert.match(shown, /✎ Current is proportional to voltage\./);
	assert.match(shown, /why do voltages add\? › what is ohm's law\?/);

	// Scrolled up, the whole record is there: no query is left out, as the inline screen leaves out all but ten.
	for (let i = 0; i < 12; i++) terminal.type("\x1b[5~");
	lines = frame();
	assert.match(lines[0], /^ omo · /);
	assert.match(lines.join("\n"), /── \d{4}-\d{2}-\d{2} · query 1$/m);
	assert.doesNotMatch(lines.join("\n"), /earlier quer/);
	tui.stop({ preserveScreen: true });
	await session.dispose();
});

test("/inline and /fullscreen switch screens on the same session and are remembered; quitting leaves the terminal as it was", async () => {
	const { session } = await longRecord();
	const switched: string[] = [];
	const { terminal, frame } = open(session, { onSwitch: (s) => switched.push(s) });
	const type = (text: string) => {
		for (const ch of text) terminal.type(ch);
		terminal.type("\r");
	};
	type("/fullscreen");
	assert.match(frame().join("\n"), /already fullscreen/);
	assert.equal(readConfig().screen, "fullscreen");
	type("/inline");
	assert.deepEqual(switched, ["inline"]);
	assert.equal(readConfig().screen, "inline");
	// Put away like a pager: the alternate screen is left, and the record is not printed into the scrollback.
	const exit = terminal.output.lastIndexOf("\x1b[?1049l");
	assert.ok(exit > 0);
	assert.doesNotMatch(stripTerminalSequences(terminal.output.slice(exit)), /Current is proportional/);
	await session.dispose();
});

/** A folder holding one PDF whose page has a few lines of text. */
function pdfFolder(): string {
	const doc = new mupdf.PDFDocument();
	const font = doc.addSimpleFont(new mupdf.Font("Times-Roman"));
	const lines = ["Ohm's law states that the current through a conductor", "is proportional to the voltage across it.", "V = I R"];
	const text = lines.map((line, i) => `BT /F1 14 Tf 72 ${720 - i * 20} Td (${line.replace(/'/g, "\\'")}) Tj ET`).join("\n");
	doc.insertPage(-1, doc.addPage([0, 0, 612, 792], 0, doc.addObject({ Font: { F1: font } }), text));
	const root = temp("pdf");
	writeFileSync(join(root, "ohm.pdf"), doc.saveToBuffer("").asUint8Array());
	return root;
}

test("a resized screen sends its page images again: Ghostty forgets them when pi-tui clears the screen to redraw it", async () => {
	const before = getCapabilities();
	setCapabilities({ ...before, images: "kitty" });
	try {
		const workspace = await openWorkspace({ root: pdfFolder(), data: temp("data") });
		const { session } = await fauxSession({ workspace });
		const ref = (workspace.catalog.snap({ file: "ohm.pdf/p0001.txt", startLine: 1, endLine: 2 }) as { ref: Ref }).ref;
		session.recordMap("what is ohm's law?", { paths: [ref], needs: [], restates: [] });
		session.read(ref);
		const { tui, terminal, frame } = open(session);
		const sent = () => (terminal.output.match(/\x1b_Ga=T/g) ?? []).length;
		// A page not drawn before is drawn once the screen is up.
		for (let waited = 0; sent() === 0 && waited < 5000; waited += 20) {
			await new Promise((r) => setTimeout(r, 20));
			frame();
		}
		assert.equal(sent(), 1, `the page is drawn: ${frame().join("\n")}`);
		frame();
		assert.equal(sent(), 1, "and not sent again while nothing changes");
		// Only the height changes, as when a tiling window manager makes room for another window.
		terminal.rows = 20;
		const from = terminal.output.length;
		frame();
		const redraw = terminal.output.slice(from);
		assert.match(redraw, /\x1b\[2J/);
		assert.match(redraw, /\x1b_Ga=T/, "the page is sent again, not only placed");
		tui.stop({ preserveScreen: true });
		await session.dispose();
	} finally {
		setCapabilities(before);
	}
});

test("reopened, a folder goes on where it was left: a note typed on the paths is about the passage read last", async () => {
	const { workspace, session } = await fauxSession();
	const ref = (p: typeof ohm) => (workspace.catalog.snap({ file: p.file, startLine: p.start_line, endLine: p.end_line }) as { ref: Ref }).ref;
	session.recordMap("why do voltages add?", { paths: [ref(voltageLaw), ref(ohm)], needs: [], restates: [] });
	session.read(ref(ohm));
	const { tui, terminal, frame } = open(session);
	terminal.type("\x1b[B"); // down to the paths
	terminal.type("I");
	assert.match(frame().join("\n"), /── note on ohm\.md:3 /);
	tui.stop({ preserveScreen: true });
	await session.dispose();
});
