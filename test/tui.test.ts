// Settings and the store in a new temporary folder, however the test is run: never the person's own.
import "./isolate.ts";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxProvider, getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { stripTerminalSequences } from "@earendil-works/pi-tui";

// An empty settings folder for this test, so the real one is neither read nor changed.
process.env.OMO_DIR = mkdtempSync(join(tmpdir(), "omo-tui-settings-"));
// An export with no place given goes where config.json says, else to ~/omo-export: here, never the home folder.
writeFileSync(join(process.env.OMO_DIR, "config.json"), JSON.stringify({ exportTo: mkdtempSync(join(tmpdir(), "omo-tui-export-")) }));
import { createRuntime } from "../src/models.ts";
import { createSession, openWorkspace } from "../src/session.ts";
import { askToSetAside, askWhichFolder, startTui } from "../src/tui.ts";
import { viewStore } from "../src/store.ts";
import type { Ref } from "../src/units.ts";
import { FakeTerminal } from "./fake-terminal.ts";
import { calls, articleWorkspace, env, fauxSession, offer, passage, shown } from "./faux.ts";

const series = passage("series.md", "In a series circuit, the current that flows through each");
const voltageLaw = passage("kirchhoff.md", "Kirchhoff's second law");
const ohm = passage("ohm.md", "**Ohm's law** states that");
/** Where a passage is, as it appears on screen, for a pattern. */
const [S, V, O] = [series, voltageLaw, ohm].map((p) => shown(p).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));

test("a query shows paths, reading one opens the next, a note is judged, the model selector opens", async () => {
	const workspace = await articleWorkspace();
	const { ledger, root } = workspace;
	// The built-in catalog with a placeholder key, so one provider's models are listed, and a scripted model that runs
	// the tasks. No real model is called.
	const runtime = await createRuntime({ dir: process.env.OMO_DIR!, authContext: env({ OPENAI_API_KEY: "placeholder" }) });
	const faux = fauxProvider({ provider: "faux", models: [{ id: "m", reasoning: true }] });
	await runtime.setProvider(faux.provider);
	faux.setResponses([
		calls(...offer({ paths: [{ ...series, needs: [voltageLaw] }, voltageLaw, ohm] })),
		calls(["judge_claim", { supports: [], contradicts: [series], missing: [] }]),
		calls(["judge_claim", { supports: [], contradicts: [], missing: [] }]),
	]);
	const session = createSession({ workspace, runtime, configDir: process.env.OMO_DIR!, overrides: { model: "faux/m" }, outside: false, labels: false });

	const terminal = new FakeTerminal();
	let quit = false;
	const { tui, idle } = startTui({ screen: "inline", session, onQuit: () => (quit = true), terminal });
	assert.deepEqual(terminal.titles, [`omo · ${root}`]);
	const screen = (width = 100) => stripTerminalSequences(tui.render(width).join("\n"));
	const press = async (key: string) => {
		terminal.type(key);
		await new Promise((r) => setTimeout(r, 20));
	};
	const enter = async (text: string) => {
		for (const ch of text) terminal.type(ch);
		terminal.type("\r");
		await new Promise((r) => setTimeout(r, 20));
		await idle();
	};

	await enter("Why do series resistors add?");
	let shown = screen();
	assert.match(shown, /Why do series resistors add\?/);
	// Only the passage that needs nothing is offered first.
	assert.match(shown, new RegExp(String.raw`${V}`));
	assert.doesNotMatch(shown, new RegExp(String.raw`${S}`));
	assert.match(shown, /3 passages found · 2 to read now/);
	// One line under the prompt: outside sources, each task's model, and the keys that apply on the path list.
	// One model for every task is named once.
	assert.match(shown, / outside off · m:medium\s+enter read · tab I know this · esc prompt/);
	// On a narrow terminal the header stays one line, the folder cut in the middle. The width is set from the header
	// itself, since the temporary folder's path is short on some systems and long on others.
	const header = ` omo · ${root} · 4 sources`;
	assert.match(screen(header.length - 4).split("\n")[0], /^ omo · \/.*\.\.\..* · 4 sources$/);
	// The prompt's label is cut to fit, not dropped.
	assert.match(screen(30), /── query ─+\n/);
	// On a narrow terminal the keys stay and the settings are cut.
	assert.match(screen(60), /\n .*\.\.\.\s+enter read · tab I know this · esc prompt$/);
	assert.match(shown, /── query ─+/);

	// Both passages that need nothing are listed, and the arrows move between them in both directions.
	assert.match(shown, new RegExp(String.raw`→\s+${V}`));
	assert.match(shown, new RegExp(String.raw`${O}`));
	terminal.type("\x1b[B");
	await new Promise((r) => setTimeout(r, 20));
	assert.match(screen(), new RegExp(String.raw`→\s+${O}`));
	terminal.type("\x1b[A");
	await new Promise((r) => setTimeout(r, 20));
	assert.match(screen(), new RegExp(String.raw`→\s+${V}`));

	terminal.type("\r"); // read the offered path
	await new Promise((r) => setTimeout(r, 20));
	shown = screen();
	// A local text file is shown with its line numbers.
	assert.match(shown, new RegExp(String.raw`\n\s+${voltageLaw.start_line}  This law, also called `));
	assert.match(shown, new RegExp(String.raw`${S}`));
	assert.ok(ledger.events.some((e) => e.kind === "read"));

	terminal.type("\x1b"); // back to the prompt
	for (const ch of "/note Series resistors share the voltage equally.") terminal.type(ch);
	terminal.type("\r");
	await new Promise((r) => setTimeout(r, 50));
	shown = screen();
	// Each tool call is one line: the tool and the sources it looks at.
	assert.match(shown, /✓ chose paths: 3 passages/);
	// The judgement is put to the person as the passages it points at, under what it says of the note.
	assert.match(shown, new RegExp(String.raw`says otherwise than your note[\s\S]*${S}`));
	// The note again, a row per passage with its first words, what keeping does, and the keys in plain words.
	assert.match(
		shown,
		new RegExp(
			String.raw`Your note: Series resistors share the voltage equally\.[\s\S]*Do these passages match your note\?[\s\S]*→ ✓ says otherwise · ${S} · “In a series circuit[\s\S]*Agreeing it contradicts your note: it comes back for you to reread\.[\s\S]*Disagreeing changes nothing\.[\s\S]*space agree or disagree[\s\S]*enter done[\s\S]*esc disagree with all`,
		),
	);
	// While the judgement waits, esc answers it, so the line under it offers only ctrl+c to stop.
	assert.match(shown, /ctrl\+c stop$/);
	await press("\r");
	await idle();
	shown = screen();
	assert.match(shown, /✎ Series resistors share the voltage equally\.[\s\S]*accepted/);
	// Accepted, the passage it contradicts is offered first.
	assert.match(shown, new RegExp(String.raw`→\s+${S}`));

	// Shift+tab changes what plain text is taken as: a query, a note, a source to add, and round again.
	terminal.type("\x1b");
	await new Promise((r) => setTimeout(r, 20));
	assert.match(screen(), /── query ─/);
	terminal.type("\x1b[Z");
	await new Promise((r) => setTimeout(r, 20));
	assert.match(screen(), /── note · type, or drop/);
	await enter("Voltages in a loop add up to the source voltage.");
	assert.match(screen(), /✎ Voltages in a loop add up to the source voltage\./);
	assert.equal(ledger.events.filter((e) => e.kind === "note").length, 2);
	terminal.type("\x1b");
	terminal.type("\x1b[Z");
	await new Promise((r) => setTimeout(r, 20));
	assert.match(screen(), /── source · a web address, or drop a file/);
	terminal.type("\x1b[Z");
	await new Promise((r) => setTimeout(r, 20));
	assert.match(screen(), /── query ─/);

	await enter("/outside on");
	assert.match(screen(), /outside on · m:medium\s+shift\+tab mode · ↓ paths/);
	await enter("/nonsense");
	assert.match(screen(), /unknown command/);

	await enter("/model judge");
	shown = screen();
	assert.match(shown, /gpt|claude|gemini/i); // the model selector lists the signed-in provider's models
	assert.match(shown, /Signed-in providers only · \/login for more/);
	assert.match(shown, /for notes/);
	// The model in use first, then the others by provider.
	assert.match(shown, /→ m \[faux\] ✓\s+\S+ \[openai\]/);
	assert.match(shown, /enter select  esc cancel/);
	await press("\x1b[B");
	await press("\r");
	// The choice is kept in omo's own settings folder.
	const kept = JSON.parse(readFileSync(join(process.env.OMO_DIR!, "config.json"), "utf8"));
	assert.match(kept.models.judge, /^openai\//);
	assert.equal(kept.models.map, undefined);
	// A model that can think is followed by the thinking selector for the same task; esc keeps the level.
	if (session.choice("judge")!.levels.length > 1) {
		assert.match(screen(), /Thinking Level/);
		await press("\x1b");
	}
	assert.match(screen(), /── query ─/);

	// A model named exactly is applied at once, then its levels are offered; the status line follows.
	const thinker = runtime.available().find((m) => m.provider === "openai" && m.reasoning && getSupportedThinkingLevels(m).includes("high"));
	assert.ok(thinker, "a signed-in model that can think");
	await enter(`/model judge ${thinker.provider}/${thinker.id}`);
	assert.match(screen(), new RegExp(`model for notes: ${thinker.id}`));
	assert.match(screen(), /Thinking Level[\s\S]*for notes[\s\S]*high\s+Deep reasoning \(~16k tokens\)/);
	assert.doesNotMatch(screen(), /cycles thinking levels|set as default/);
	await press("\x1b");
	await enter("/thinking judge HIGH");
	assert.match(screen(), new RegExp(`thinking for notes: high[\\s\\S]*notes ${thinker.id}:high`));
	await enter("/thinking judge loud");
	assert.match(screen(), /no level "loud" for notes; try off, .*high/);

	// Anything else opens the selector, its search started with what was typed.
	await enter("/model map zzz-no-such-model");
	assert.match(screen(), /zzz-no-such-model/);
	assert.equal(session.choice("map")?.model.provider, "faux");
	await press("\x1b");

	// Bare /model and /thinking first ask which tasks, each with what it is now.
	await enter("/model");
	assert.match(screen(), / Model *\n[\s\S]*→ all tasks[\s\S]*  paths[\s\S]*  notes[\s\S]*↑↓ navigate  enter select  esc cancel/);
	assert.match(screen(), new RegExp(`notes · ${thinker.id}`));
	await press("\x1b");
	assert.match(screen(), /── query ─/);
	await enter("/thinking");
	assert.match(screen(), /notes · high/);
	await press("\x1b[B");
	await press("\x1b[B");
	await press("\r");
	assert.match(screen(), /Thinking Level/);
	await press("\x1b");

	if (process.env.SHOW) console.log(screen());
	await enter("/quit");
	assert.equal(quit, true);
	assert.equal(terminal.titles.at(-1), "", "the terminal title is cleared");
	await session.dispose();
});

test("a task stopped at the turn limit says so and still shows the paths within reach", async () => {
	const { session, faux } = await fauxSession({ configDir: mkdtempSync(join(tmpdir(), "omo-tui-stopped-")), guide: { policy: { maxTurns: 2 } } });
	const read = calls(["read", { path: "kirchhoff.md", limit: 1 }]);
	faux.setResponses([calls(...offer({ paths: [voltageLaw] })), read, read]);
	const terminal = new FakeTerminal();
	const { tui, idle } = startTui({ screen: "inline", session, onQuit: () => {}, terminal });
	const enter = async (text: string) => {
		for (const ch of text) terminal.type(ch);
		terminal.type("\r");
		await new Promise((r) => setTimeout(r, 20));
		await idle();
	};
	await enter("Why do series resistors add?");
	assert.match(stripTerminalSequences(tui.render(100).join("\n")), new RegExp(String.raw`→\s+${V}`));
	terminal.type("\x1b");
	await enter("/note Series resistors share the voltage equally.");
	const shown = stripTerminalSequences(tui.render(100).join("\n"));
	assert.match(shown, /no answer/);
	assert.doesNotMatch(shown, /gave no judgement/);
	assert.match(shown, new RegExp(String.raw`→\s+${V}`));
	tui.stop();
});

test("in note mode a dropped file is transcribed into the prompt in its place, and enter keeps the checked text as a note", async () => {
	const workspace = await articleWorkspace();
	const runtime = await createRuntime({ dir: process.env.OMO_DIR!, authContext: env() });
	// Presents itself as a Gemini model, which takes audio.
	const faux = fauxProvider({ provider: "faux", api: "google-generative-ai", models: [{ id: "m", reasoning: true, input: ["text", "image"] }] });
	await runtime.setProvider(faux.provider);
	faux.setResponses([
		calls(["give_transcript", { transcripts: ["$V = IR$ so the current halves"] }]),
		calls(["judge_claim", { supports: [], contradicts: [], missing: [] }]),
		calls(["give_transcript", { transcripts: ["the loop law"] }]),
		calls(["judge_claim", { supports: [], contradicts: [], missing: [] }]),
	]);
	const session = createSession({ workspace, runtime, configDir: process.env.OMO_DIR!, overrides: { model: "faux/m" }, outside: false, labels: false });
	const memo = join(mkdtempSync(join(tmpdir(), "omo-tui-drop-")), "New Recording.m4a");
	writeFileSync(memo, "a voice memo");
	const dropped = `\x1b[200~${memo.replaceAll(" ", "\\ ")}\x1b[201~`;

	const terminal = new FakeTerminal();
	const { tui, idle } = startTui({ screen: "inline", session, onQuit: () => {}, terminal });
	const screen = () => stripTerminalSequences(tui.render(100).join("\n"));
	const settle = async () => {
		await new Promise((r) => setTimeout(r, 20));
		await idle();
	};
	// In query mode a file is not asked about; the person is told where it goes.
	terminal.type(dropped);
	terminal.type("\r");
	await settle();
	assert.match(screen(), /drop files in note or source mode \(shift\+tab\)/);
	assert.equal(faux.state.callCount, 0);

	terminal.type("\x1b[Z"); // note mode
	// A terminal pastes a dropped file's path, shell-escaped.
	terminal.type(dropped);
	terminal.type("\r");
	await settle();
	assert.match(screen(), /✎ .*Recording\.m4a/);
	assert.match(screen(), /check the transcript, then enter/);
	assert.match(screen(), /\$V = IR\$ so the current halves/);
	assert.ok(!workspace.ledger.events.some((e) => e.kind === "note"));

	terminal.type("\r");
	await settle();
	const transcribed = workspace.ledger.events.find((e) => e.kind === "transcribed");
	const note = workspace.ledger.events.find((e) => e.kind === "note");
	assert.ok(transcribed?.kind === "transcribed" && note?.kind === "note");
	assert.deepEqual([note.text, note.from, note.edited], ["$V = IR$ so the current halves", transcribed.id, false]);

	// Words typed around a dropped file are kept; the file's name is replaced by what was said in it.
	for (const ch of "so ") terminal.type(ch);
	terminal.type(dropped);
	for (const ch of " closes it") terminal.type(ch);
	terminal.type("\r");
	await settle();
	terminal.type("\r");
	await settle();
	const notes = workspace.ledger.events.filter((e) => e.kind === "note");
	assert.equal(notes.at(-1)?.kind === "note" && notes.at(-1)?.text, "so the loop law closes it");
	tui.stop();
});

test("typing on the path list starts a note, and a file dropped in source mode is added", async () => {
	const { session, faux, workspace } = await fauxSession({ configDir: mkdtempSync(join(tmpdir(), "omo-tui-add-")) });
	faux.setResponses([
		calls(...offer({ paths: [voltageLaw] })),
		calls(["judge_claim", { supports: [], contradicts: [], missing: [] }]),
	]);
	const terminal = new FakeTerminal();
	const { tui, idle } = startTui({ screen: "inline", session, onQuit: () => {}, terminal });
	const screen = () => stripTerminalSequences(tui.render(100).join("\n"));
	const settle = async () => {
		await new Promise((r) => setTimeout(r, 20));
		await idle();
	};
	for (const ch of "Why do series resistors add?") terminal.type(ch);
	terminal.type("\r");
	await settle();
	assert.match(screen(), new RegExp(String.raw`→\s+${V}`));
	// The path list has the keys; the first letter typed goes to a note in the prompt.
	for (const ch of "Loops sum to zero.") terminal.type(ch);
	await settle();
	assert.match(screen(), /── note · type, or drop/);
	terminal.type("\r");
	await settle();
	assert.match(screen(), /✎ Loops sum to zero\./);
	assert.equal(workspace.ledger.events.filter((e) => e.kind === "note").length, 1);

	terminal.type("\x1b[Z"); // source mode
	await settle();
	assert.match(screen(), /── source ·/);
	const dir = mkdtempSync(join(tmpdir(), "omo-tui-source-"));
	const file = join(dir, "my notes.md");
	writeFileSync(file, "# Mine\n\nV = I R.\n");
	terminal.type(`\x1b[200~${file.replaceAll(" ", "\\ ")}\x1b[201~`);
	terminal.type("\r");
	await settle();
	assert.match(screen(), /added my notes\.md/);
	assert.ok(workspace.room.sources().some((s) => s.name === "my notes.md"));
	tui.stop();
});

test("tab on the path list writes a note on that passage, and /judgements changes what is kept of a judgement", async () => {
	const { session, faux, workspace } = await fauxSession({ configDir: mkdtempSync(join(tmpdir(), "omo-tui-know-")) });
	faux.setResponses([
		calls(...offer({ paths: [voltageLaw] })),
		calls(["judge_claim", { supports: [voltageLaw], contradicts: [], missing: [] }]),
	]);
	const terminal = new FakeTerminal();
	const { tui, idle } = startTui({ screen: "inline", session, onQuit: () => {}, terminal });
	const screen = () => stripTerminalSequences(tui.render(120).join("\n"));
	const settle = async () => {
		await new Promise((r) => setTimeout(r, 30));
		await idle();
	};
	const type = (text: string) => {
		for (const ch of text) terminal.type(ch);
	};
	type("Why do series resistors add?");
	terminal.type("\r");
	await settle();
	assert.match(screen(), new RegExp(String.raw`→\s+${V}`));
	terminal.type("\t"); // I know this
	await settle();
	assert.match(screen(), new RegExp(String.raw`note on ${V}`));
	type("Around a loop the voltages add to zero.");
	terminal.type("\r");
	await new Promise((r) => setTimeout(r, 50));
	assert.match(screen(), new RegExp(String.raw`Do these passages match your note\?[\s\S]*→ ✓ says the same · ${V}`));
	terminal.type("\r");
	await settle();
	const passage = (workspace.catalog.snap({ file: voltageLaw.file, startLine: voltageLaw.start_line, endLine: voltageLaw.end_line }) as { ref: Ref }).ref;
	const note = workspace.ledger.events.findLast((e) => e.kind === "note");
	assert.deepEqual(note?.kind === "note" && note.about, passage);
	assert.equal(workspace.understanding.state(passage), "understood");

	type("/judgements");
	terminal.type("\r");
	await settle();
	assert.match(screen(), /Judged notes[\s\S]*accepted · Around a loop the voltages add to zero\./);
	terminal.type("\r");
	await settle();
	// A note picked can have its answer changed, or be deleted.
	assert.match(screen(), /→ Change your answer[\s\S]*Delete the note and its judgement/);
	terminal.type("\r");
	await settle();
	assert.match(screen(), new RegExp(String.raw`Change your answer\?[\s\S]*→ ✓ says the same · ${V}[\s\S]*esc keep`));
	terminal.type(" ");
	terminal.type("\r");
	await settle();
	assert.match(screen(), /now rejected/);
	assert.equal(workspace.understanding.state(passage), "new");
	tui.stop();
	await session.dispose();
});

test("/data shows what omo keeps; a new record sets this one aside and opens again, and deleting asks first", async () => {
	const { session, workspace } = await fauxSession({ configDir: mkdtempSync(join(tmpdir(), "omo-tui-data-")) });
	const dir = workspace.data;
	workspace.ledger.recordQuery("what is a volt?");
	let reopened = 0;
	const begin = () => {
		const terminal = new FakeTerminal();
		const { tui } = startTui({ screen: "inline", session, onQuit: () => {}, onReopen: () => reopened++, terminal });
		const screen = () => stripTerminalSequences(tui.render(120).join("\n"));
		const press = async (keys: string) => {
			terminal.type(keys);
			await new Promise((r) => setTimeout(r, 30));
		};
		const command = async (text: string) => {
			for (const ch of text) terminal.type(ch);
			await press("\r");
			if (!/Delete all data/.test(screen())) await press("\r");
		};
		return { tui, screen, press, command };
	};
	const first = begin();
	await first.command("/data");
	assert.match(first.screen(), /data: \S+ · \d+ (B|KB|MB)/);
	assert.match(first.screen(), /record: \d+ entries since \d{4}-\d\d-\d\d/);
	assert.match(first.screen(), /Data[\s\S]*→ Folders: see and delete what is kept of each[\s\S]*Export your whole record as an Obsidian vault[\s\S]*Start a new record \(this one is set aside\)[\s\S]*Delete copies nothing uses[\s\S]*Delete all data[\s\S]*esc back/);
	assert.doesNotMatch(first.screen(), /Delete set-aside records/);
	await first.press("\x1b[B");
	await first.press("\x1b[B");
	await first.press("\r");
	assert.equal(reopened, 1);
	assert.deepEqual(viewStore(dir).aside.length, 1);
	assert.equal(viewStore(dir).record, undefined);

	const second = begin();
	await second.command("/data");
	assert.match(second.screen(), /set aside: 1 record/);
	await second.press("\x1b[B");
	await second.press("\x1b[B");
	await second.press("\x1b[B");
	await second.press("\r");
	assert.match(second.screen(), /Delete set-aside records\? This cannot be undone\.[\s\S]*→ Cancel/);
	await second.press("\r"); // Cancel
	assert.equal(viewStore(dir).aside.length, 1);
	await second.command("/data");
	await second.press("\x1b[B");
	await second.press("\x1b[B");
	await second.press("\x1b[B");
	await second.press("\r");
	await second.press("\x1b[B");
	await second.press("\r"); // Delete
	assert.equal(viewStore(dir).aside.length, 0);
	assert.match(second.screen(), /deleted set-aside records/);
	second.tui.stop();
	await session.dispose();
});

test("a record omo cannot read is put to the person before anything opens: set it aside, or quit", async () => {
	for (const [keys, go] of [["\r", true], ["\x1b[B\r", false], ["\x1b", false]] as const) {
		const terminal = new FakeTerminal();
		const answer = askToSetAside("Your record is in format 3; this omo reads format 4.", terminal);
		await new Promise((r) => setTimeout(r, 20));
		for (const key of keys === "\x1b[B\r" ? ["\x1b[B", "\r"] : [keys]) {
			terminal.type(key);
			await new Promise((r) => setTimeout(r, 20));
		}
		assert.equal(await answer, go);
	}
});

test("a folder with a lot in it asks first: what there is and where, and offers the folders inside it with the most PDFs", async () => {
	const part = (name: string, files: number, pdfs: number, more = false) => ({ name, files, bytes: files * 300_000, pdfs, images: 0, more });
	const survey = {
		root: "/x/home",
		files: 6830,
		bytes: 6830 * 300_000,
		pdfs: 912,
		images: 0,
		more: true,
		unchanged: 0,
		parts: [part("Library", 5000, 12, true), part("Downloads", 1830, 900)],
		sources: [{ path: "Downloads", pdfs: 900 }, { path: "dev/academic/kit/lectures/fub", pdfs: 19 }],
	};
	for (const [keys, folder] of [[["\r"], "/x/home/Downloads"], [["\x1b[B", "\r"], "/x/home/dev/academic/kit/lectures/fub"], [["\x1b[B", "\x1b[B", "\r"], "/x/home"], [["\x1b"], undefined]] as const) {
		const terminal = new FakeTerminal();
		const answer = askWhichFolder(survey, terminal);
		await new Promise((r) => setTimeout(r, 20));
		const screen = stripTerminalSequences(terminal.output);
		assert.match(screen, /\/x\/home has more to read/);
		assert.match(screen, /6,830\+ files \(912 PDFs\) · 1\.9 GB\+/);
		assert.match(screen, /Downloads\s+1,830 files \(900 PDFs\) · 523\.6 MB +\r\n/);
		assert.match(screen, /Library\s+5,000\+ files \(12 PDFs\) · /);
		assert.match(screen, /→ Open Downloads instead \(900 PDFs\)[\s\S]*Open dev\/academic\/kit\/lectures\/fub instead \(19 PDFs\)[\s\S]*Read all of \/x\/home[\s\S]*Quit/);
		for (const key of keys) {
			terminal.type(key);
			await new Promise((r) => setTimeout(r, 20));
		}
		assert.equal(await answer, folder);
	}
});

test("empty enter does nothing; a folder opened again shows its history and its paths, and /history takes a query up again", async () => {
	const { session, faux, workspace } = await fauxSession({ configDir: mkdtempSync(join(tmpdir(), "omo-tui-reopen-")) });
	faux.setResponses([calls(...offer({ paths: [voltageLaw] }))]);
	const terminal = new FakeTerminal();
	const { tui, idle } = startTui({ screen: "inline", session, onQuit: () => {}, terminal });
	const settle = async () => {
		await new Promise((r) => setTimeout(r, 20));
		await idle();
	};
	terminal.type("\r");
	await settle();
	assert.equal(faux.state.callCount, 0);
	assert.ok(!workspace.ledger.events.some((e) => e.kind === "query"));
	for (const ch of "Why do series resistors add?") terminal.type(ch);
	terminal.type("\r");
	await settle();
	terminal.type("\x1b"); // back to the prompt
	terminal.type("\r");
	await settle();
	assert.equal(faux.state.callCount, 1);
	assert.equal(workspace.ledger.events.filter((e) => e.kind === "query").length, 1);
	tui.stop();
	await session.dispose();

	const reopened = await openWorkspace({ root: workspace.root, data: workspace.data });
	const { session: again } = await fauxSession({ workspace: reopened, configDir: mkdtempSync(join(tmpdir(), "omo-tui-reopen-")) });
	const next = new FakeTerminal();
	const { tui: shown } = startTui({ screen: "inline", session: again, onQuit: () => {}, terminal: next });
	const screen = stripTerminalSequences(shown.render(100).join("\n"));
	assert.match(screen, /── \d{4}-\d\d-\d\d · Why do series resistors add\?/);
	assert.doesNotMatch(screen, /earlier quer/);
	assert.match(screen, new RegExp(String.raw`${V}`));
	// The keyboard stays on the prompt; the arrow goes down to the paths.
	assert.match(screen, /shift\+tab mode · ↓ paths/);

	const view = () => stripTerminalSequences(shown.render(100).join("\n"));
	for (const ch of "/history") next.type(ch);
	next.type("\r");
	await new Promise((r) => setTimeout(r, 20));
	if (!/History/.test(view())) next.type("\r");
	await new Promise((r) => setTimeout(r, 20));
	assert.match(view(), /History[\s\S]*→ \d{4}-\d\d-\d\d · Why do series resistors add\? · 0 read, 0 notes[\s\S]*esc back/);
	next.type("\r");
	await new Promise((r) => setTimeout(r, 20));
	// A query picked can be continued, or deleted.
	assert.match(view(), /→ Continue it[\s\S]*Delete this query, with what was read and written under it/);
	next.type("\r");
	await new Promise((r) => setTimeout(r, 20));
	assert.equal(view().match(/· Why do series resistors add\?/g)?.length, 2);
	assert.match(view(), new RegExp(String.raw`${V}`));
	shown.stop();
	await again.dispose();
});

test("the question about a note shows fixed words first, then the title and row words the notes model writes", async () => {
	const { session, faux } = await fauxSession({ configDir: mkdtempSync(join(tmpdir(), "omo-tui-labels-")), labels: true });
	session.recordQuery("why do series resistors add?");
	faux.setResponses([
		calls(["judge_claim", { supports: [voltageLaw], contradicts: [series], missing: [] }]),
		fauxAssistantMessage(
			JSON.stringify({
				title: "Do these say how the voltage splits?",
				rows: [
					{ agree: "says the voltages add up", disagree: "doesn't say the voltages add up" },
					{ agree: "says it's not shared equally", disagree: "doesn't contradict your note" },
				],
			}),
		),
	]);
	const terminal = new FakeTerminal();
	const { tui } = startTui({ screen: "inline", session, onQuit: () => {}, terminal });
	const screen = () => stripTerminalSequences(tui.render(110).join("\n"));
	const wait = () => new Promise((r) => setTimeout(r, 50));
	for (const ch of "/note Series resistors share the voltage equally.") terminal.type(ch);
	terminal.type("\r");
	await wait();
	assert.match(screen(), new RegExp(String.raw`Do these say how the voltage splits\?[\s\S]*→ ✓ says the voltages add up · ${V} · “[\s\S]*✓ says it's not shared equally · ${S} · “`));
	assert.doesNotMatch(screen(), /Do these passages match your note/);
	terminal.type("\x1b[B");
	terminal.type(" ");
	await wait();
	assert.match(screen(), new RegExp(String.raw`→ ✗ doesn't contradict your note · ${S}`));
	terminal.type("\r");
	await wait();
	await session.dispose();
	tui.stop();
});

test("tool lines name sources only; a judgement is rejected by choice or esc, and a stop takes the question away", async () => {
	const { session, faux, workspace } = await fauxSession({ configDir: mkdtempSync(join(tmpdir(), "omo-tui-approve-")) });
	const judge = calls(["judge_claim", { supports: [voltageLaw], contradicts: [], missing: [] }]);
	faux.setResponses([
		calls(
			["grep", { pattern: "SECRET-PATTERN", path: "." }],
			["search_map", { query: "SECRET-QUERY" }],
			["read", { path: "kirchhoff.md", offset: voltageLaw.start_line, limit: 1 }],
			["grep", { pattern: "SECRET-PATTERN", path: "." }],
			["read", { path: "kirchhoff.md", offset: 9, limit: 1 }],
		),
		calls(...offer({ paths: [voltageLaw] })),
		judge,
		judge,
		judge,
	]);
	const terminal = new FakeTerminal();
	const { tui, idle } = startTui({ screen: "inline", session, onQuit: () => {}, terminal });
	const screen = () => stripTerminalSequences(tui.render(100).join("\n"));
	const wait = () => new Promise((r) => setTimeout(r, 50));
	const type = (text: string) => {
		for (const ch of text) terminal.type(ch);
		terminal.type("\r");
	};
	type("Why do series resistors add?");
	await wait();
	await idle();
	const shown = screen();
	// One line per tool, the places it read grouped by source.
	assert.match(shown, /✓ searched ×2 *\n *✓ checked your record *\n *✓ read kirchhoff\.md:9, 32 *\n/);
	assert.doesNotMatch(shown, /SECRET/);

	// What each answer rejected, by passage count: the judgements here point at one passage each.
	const rejected = () => workspace.ledger.events.flatMap((e) => (e.kind === "verdict" ? [e.rejects.length] : []));
	terminal.type("\x1b");
	type("/note one");
	await wait();
	terminal.type(" "); // Disagree with the one passage, and the row says so
	await wait();
	assert.match(screen(), /→ ✗ doesn't say the same · kirchhoff\.md:32 · “/);
	terminal.type("\r");
	await wait();
	await idle();
	assert.match(screen(), /rejected/);
	type("/note two");
	await wait();
	terminal.type("\x1b"); // esc rejects, and does not stop the task
	await wait();
	await idle();
	assert.deepEqual(rejected(), [1, 1]);
	assert.equal(workspace.understanding.state((workspace.catalog.snap({ file: voltageLaw.file, startLine: voltageLaw.start_line, endLine: voltageLaw.end_line }) as { ref: readonly string[] }).ref), "new");

	type("/note three");
	await wait();
	assert.match(screen(), /Do these passages match your note/);
	terminal.type("\x03"); // ctrl+c stops the task while it waits
	await wait();
	await idle();
	assert.doesNotMatch(screen(), /Do these passages match your note/);
	assert.match(screen(), /stopped/);
	assert.deepEqual(rejected(), [1, 1]);
	// The prompt is back and takes input.
	assert.match(screen(), /── (query|note)\b/);
	tui.stop();
	await session.dispose();
});

test("a folder opens with its last ten queries in short: places read, notes in full, each judgement's answer", async () => {
	const { session, workspace } = await fauxSession({ configDir: mkdtempSync(join(tmpdir(), "omo-tui-history-")) });
	const ref = (workspace.catalog.snap({ file: voltageLaw.file, startLine: voltageLaw.start_line, endLine: voltageLaw.end_line }) as { ref: Ref }).ref;
	for (let i = 1; i <= 11; i++) session.recordMap(`query ${i}`, { paths: [], needs: [], restates: [] });
	session.read(ref);
	const note = workspace.ledger.recordNote("The voltages around a loop add up to zero.");
	workspace.ledger.add({ kind: "judged", id: "j", note, supports: [ref], opposes: [], missing: [ref], query: workspace.ledger.currentQuery()?.id });
	workspace.ledger.add({ kind: "verdict", judgement: "j", rejects: [ref] });

	const { tui } = startTui({ screen: "inline", session, onQuit: () => {}, terminal: new FakeTerminal() });
	const screen = stripTerminalSequences(tui.render(100).join("\n"));
	assert.match(screen, /1 earlier query · \/history/);
	const lines = screen.split("\n").map((line) => line.trimEnd());
	assert.ok(!lines.some((line) => line.endsWith("· query 1")));
	const block = lines.findIndex((line) => line.endsWith("· query 11"));
	assert.ok(lines.findIndex((line) => line.endsWith("· query 2")) < block);
	assert.deepEqual(lines.slice(block + 1, block + 4), [` read ${shown(voltageLaw)}`, " ✎ The voltages around a loop add up to zero.", " judgement accepted 1 of 2"]);
	tui.stop();
	await session.dispose();
});
