// Settings and the store in a new temporary folder, however the test is run: never the person's own.
import "./isolate.ts";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { startTui } from "../src/tui.ts";
import type { Ref } from "../src/units.ts";
import { FakeTerminal } from "./fake-terminal.ts";
import { calls, fauxSession, passage } from "./faux.ts";

const voltageLaw = passage("kirchhoff.md", "Kirchhoff's second law");
const ohm = passage("ohm.md", "**Ohm's law** states that");

function open(session: Awaited<ReturnType<typeof fauxSession>>["session"], onReopen: () => void = () => {}) {
	const terminal = new FakeTerminal();
	const { tui, idle } = startTui({ screen: "inline", session, onQuit: () => {}, onReopen, terminal });
	const screen = () => stripTerminalSequences(tui.render(110).join("\n"));
	const settle = async () => {
		await new Promise((r) => setTimeout(r, 30));
		await idle();
	};
	return { tui, terminal, screen, settle, typed: (text: string) => [...text].forEach((ch) => terminal.type(ch)) };
}

test("opened again, a folder gives back the words left in the prompt, what was typed here under ↑, and a note left unchecked", async () => {
	const { workspace, session, faux } = await fauxSession();
	session.recordMap("why do voltages add?", { paths: [], needs: [], restates: [] });
	// Written, then omo was quit while it was being judged.
	workspace.ledger.recordNote("Voltages add around a loop.");

	const first = open(session);
	first.terminal.type("\x1b[Z"); // shift+tab: note mode
	first.typed("half a thou");
	first.terminal.type("\x03"); // ctrl+c
	assert.ok(existsSync(join(workspace.room.stateDir, "draft.json")));

	const second = open(session);
	let shown = second.screen();
	assert.match(shown, /── note · type, or drop/);
	assert.match(shown, /half a thou/);
	assert.match(shown, /your note "Voltages add around a loop\." was not checked · \/check checks it now/);
	assert.ok(!existsSync(join(workspace.room.stateDir, "draft.json")), "given back once");
	second.terminal.type("\x15"); // ctrl+u: clear the line
	second.terminal.type("\x1b[A");
	assert.match(second.screen(), /Voltages add around a loop\./);
	second.terminal.type("\x1b[A");
	assert.match(second.screen().split("── note")[1], /why do voltages add\?/);
	second.terminal.type("\x1b[B");
	second.terminal.type("\x1b[B");
	assert.equal(second.screen().split("── note")[1].split("\n")[1].trim(), "");

	faux.setResponses([calls(["judge_claim", { supports: [voltageLaw], contradicts: [], missing: [] }])]);
	second.typed("/check");
	second.terminal.type("\r");
	// The judgement is put to the person, as for a note just written.
	for (let waited = 0; !/says the same/.test(second.screen()) && waited < 3000; waited += 20) await new Promise((r) => setTimeout(r, 20));
	assert.match(second.screen(), /says the same/);
	second.terminal.type("\r");
	await second.settle();
	shown = second.screen();
	assert.match(shown, /✎ Voltages add around a loop\./);
	const judged = workspace.ledger.events.filter((e) => e.kind === "judged");
	assert.equal(judged.length, 1);
	assert.equal(session.unchecked(), undefined);
	second.tui.stop();
	await session.dispose();
});

test("a query is deleted from /history with its detours, for good, and the folder opens again", async () => {
	const { workspace, session } = await fauxSession();
	const ref = (p: typeof ohm) => (workspace.catalog.snap({ file: p.file, startLine: p.start_line, endLine: p.end_line }) as { ref: Ref }).ref;
	session.recordMap("main", { paths: [ref(voltageLaw), ref(ohm)], needs: [], restates: [] });
	session.recordMap("side", { paths: [ref(ohm)], needs: [], restates: [] });
	session.read(ref(ohm));
	session.read(ref(voltageLaw));
	session.recordMap("other", { paths: [], needs: [], restates: [] });
	let reopened = 0;
	const { terminal, screen, settle, typed, tui } = open(session, () => reopened++);
	typed("/history");
	terminal.type("\r");
	await settle();
	if (!/History/.test(screen())) terminal.type("\r");
	await settle();
	// other, main, ↳ side: main is second.
	terminal.type("\x1b[B");
	terminal.type("\r");
	await settle();
	assert.match(screen(), /→ Continue it[\s\S]*Delete this query and its detour, with what was read and written under them/);
	terminal.type("\x1b[B");
	terminal.type("\r");
	await settle();
	assert.match(screen(), /Delete this query and its detour: "main"\? It goes from your record for good[\s\S]*→ Cancel/);
	terminal.type("\x1b[B");
	terminal.type("\r");
	await settle();
	assert.equal(reopened, 1);
	const record = readFileSync(join(workspace.data, "ledger.jsonl"), "utf8");
	assert.ok(!/"text":"(main|side)"/.test(record));
	assert.ok(record.includes('"text":"other"'));
	tui.stop();
	await session.dispose();
});
