// Settings and the store in a new temporary folder, however the test is run: never the person's own.
import "./isolate.ts";
import assert from "node:assert/strict";
import * as mupdf from "mupdf";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { test } from "node:test";
import { exportRecord } from "../src/export.ts";
import { forgetNote, rewriteRecord } from "../src/ledger.ts";
import { pageTitles } from "../src/pdf.ts";
import { openWorkspace, type Workspace } from "../src/session.ts";
import type { Ref } from "../src/units.ts";
import { articleWorkspace, calls, fauxSession, passage, temp } from "./faux.ts";

const series = passage("series.md", "In a series circuit, the current that flows through each");
const voltageLaw = passage("kirchhoff.md", "Kirchhoff's second law");
const ohm = passage("ohm.md", "**Ohm's law** states that");

/** Every file under a directory, relative to it. */
const files = (dir: string): string[] =>
	readdirSync(dir, { recursive: true, withFileTypes: true })
		.filter((e) => e.isFile())
		.map((e) => relative(dir, join(e.parentPath, e.name)))
		.sort();

/** The wikilinks of the vault's notes that name no file there, as Obsidian finds a note: by its name alone. */
function broken(vault: string): string[] {
	const all = files(vault);
	const names = new Set(all.map((f) => (f.endsWith(".md") ? basename(f, ".md") : basename(f))));
	return all
		.filter((f) => f.endsWith(".md"))
		.flatMap((f) =>
			[...readFileSync(join(vault, f), "utf8").matchAll(/\[\[([^\]|]+)(\|[^\]]*)?\]\]/g)].filter((m) => !names.has(m[1])).map((m) => `${f} → ${m[1]}`),
		);
}

const read = (vault: string, path: string) => readFileSync(join(vault, path), "utf8");
const refOf = (workspace: Workspace, p: typeof ohm) => (workspace.catalog.snap({ file: p.file, startLine: p.start_line, endLine: p.end_line }) as { ref: Ref }).ref;

test("the whole record is an Obsidian vault: each folder's sources, passages, queries and notes, linked as the understanding graph", async () => {
	const { workspace, session, faux } = await fauxSession();
	const ref = (p: typeof ohm) => refOf(workspace, p);
	session.recordMap("Why do series resistors add?", { paths: [ref(series), ref(voltageLaw), ref(ohm)], needs: [{ passage: ref(series), needs: ref(voltageLaw) }], restates: [] });
	session.read(ref(ohm));
	session.recordMap("what is a volt?", { paths: [ref(voltageLaw)], needs: [], restates: [] });
	session.read(ref(voltageLaw));
	faux.setResponses([calls(["judge_claim", { supports: [voltageLaw], contradicts: [], missing: [series] }])]);
	await session.note("Around a loop the voltages add to zero.", { approve: async () => [ref(series)] });
	// A second folder of the record, not open.
	const other = await articleWorkspace(temp("lectures"), workspace.data);
	other.ledger.noteUnits(other.catalog, [refOf(other, ohm)]);
	other.ledger.recordQuery("what does a resistor do?");
	other.ledger.recordRead(refOf(other, ohm));

	const vault = temp("vault");
	// Something of the person's own in the vault stays, and so does what is left of an export as omo first wrote it.
	mkdirSync(join(vault, "mine"));
	writeFileSync(join(vault, "mine", "plans.md"), "my plans\n");
	mkdirSync(join(vault, "old", "Queries"), { recursive: true });
	writeFileSync(join(vault, "old", "Queries", "a query.md"), "old\n");
	writeFileSync(join(vault, "old", ".omo-export.json"), JSON.stringify({ files: ["Queries/a query.md"] }));
	writeFileSync(join(vault, "old", "own.md"), "mine\n");

	const done = exportRecord({ data: workspace.data, to: vault, open: workspace });
	assert.deepEqual({ ...done, dir: basename(done.dir) }, { dir: basename(vault), folders: 2, sources: 3, passages: 3, queries: 3, notes: 1, images: 0 });
	const here = basename(workspace.root);
	const there = basename(other.root);
	const written = files(vault);
	assert.ok(written.includes(join(here, `${here}.md`)) && written.includes(join(there, `${there}.md`)));
	assert.deepEqual(broken(vault), []);
	assert.ok(!existsSync(join(vault, "old", "Queries")));
	assert.equal(read(vault, "old/own.md"), "mine\n");
	assert.equal(read(vault, "mine/plans.md"), "my plans\n");

	// A passage is named by the heading it sits under and its source, or by its first words before any heading. It
	// belongs to the open folder, which has it too.
	const passages = written.filter((f) => f.startsWith(`${here}/passages/`));
	assert.equal(passages.length, 3);
	assert.equal(written.filter((f) => f.startsWith(`${there}/passages/`)).length, 0);
	const named = (source: string) => basename(passages.find((f) => f.endsWith(`(${source}).md`))!, ".md");
	assert.ok(passages.every((f) => / \((series|kirchhoff|ohm)\)\.md$/.test(f)), passages.join("\n"));
	assert.equal(named("kirchhoff"), "Kirchhoff's voltage law (kirchhoff)");
	assert.equal(named("series"), "In a series circuit, the current that flows… (series)");

	const step = read(vault, `${here}/passages/${named("series")}.md`);
	// Left out by your note, not read, and all it needs read: the next step of its query.
	assert.match(step, /^---\ntitle: ".*"\ntype: passage\ntags:\n- omo\/passage\n- omo\/next\nstate: "next: all it needs is read or understood"\n/);
	assert.match(step, /In \[\[series\.md\]\], lines \d+ · \[open it where it is\]\(file:\/\/.*series\.md#L\d+\)/);
	assert.ok(step.includes(`## Relations\n\n- in [[series.md]]\n- needs first [[${named("kirchhoff")}]] (found once)\n- next step on the way to [[Why do series resistors add]]`), step);
	const understood = read(vault, `${here}/passages/${named("kirchhoff")}.md`);
	assert.ok(understood.includes(`- needed by [[${named("series")}]]`));
	// Understood: your note, which you accepted says what it says, is its understanding in your own words.
	assert.match(understood, /## In your own words\n\n> Around a loop the voltages add to zero\.\n— \[\[Around a loop the voltages add to zero\.\]\], \d{4}-\d\d-\d\d\n/);
	const law = read(vault, `${here}/passages/${named("ohm")}.md`);
	assert.match(law, /- omo\/read\n/);
	assert.match(law, /- read \d{4}-\d\d-\d\d \d\d:\d\d, under \[\[Why do series resistors add\]\]/);
	assert.match(law, /- read \d{4}-\d\d-\d\d \d\d:\d\d, under \[\[what does a resistor do\]\]/);

	// Sources hold their passages; the folder holds its sources and its queries, the detour under the one it was on the way to.
	assert.ok(read(vault, `${here}/sources/series.md.md`).includes(`- [[${named("series")}]] · next: all it needs is read or understood`));
	// The folder's note is what you understand there, then what you only read, and what is next.
	const index = read(vault, `${here}/${here}.md`);
	assert.match(index, new RegExp(`# What I understand in ${here}\n\n\`.*${here}\`\n\n## Understood`));
	assert.ok(
		index.includes(
			`## Understood\n\n- [[${named("kirchhoff")}]], in your words: [[Around a loop the voltages add to zero.]]\n\n## Read, not yet in your own words\n\n- [[${named("ohm")}]]\n\n## Next\n\n- [[${named("series")}]], on the way to [[Why do series resistors add]]\n`,
		),
		index,
	);
	assert.match(index, /## Sources\n\n(- \[\[(series|kirchhoff|ohm)\.md\]\] · 1 passage\n){3}/);
	assert.match(index, /## Queries\n\n- \[\[Why do series resistors add\]\] · .*\n {2}- \[\[what is a volt\]\]/);

	const main = read(vault, `${here}/queries/Why do series resistors add.md`);
	assert.match(main, /## Your way along its map\n\n- \[\[.* \(series\)\]\] · next: all it needs is read or understood\n- \[\[.* \(kirchhoff\)\]\] · understood\n- \[\[.* \(ohm\)\]\] · read, not yet shown in your own words/);
	assert.match(read(vault, `${here}/queries/what is a volt.md`), /- a detour on the way to \[\[Why do series resistors add\]\]/);

	const note = read(vault, written.find((f) => f.startsWith(`${here}/notes/`))!);
	assert.match(note, /> Around a loop the voltages add to zero\./);
	assert.match(note, /- written under \[\[Why do series resistors add\]\]/);
	assert.match(note, /You disagreed with 1 of 2\./);
	assert.ok(note.includes(`- ✓ says the same as your note: [[${named("kirchhoff")}]]`));
	assert.ok(note.includes(`- ✗ your note leaves it out: [[${named("series")}]]`));

	const graph = JSON.parse(read(vault, ".obsidian/graph.json"));
	assert.deepEqual(graph.colorGroups.map((g: { query: string }) => g.query).slice(0, 2), ["tag:#omo/understood", "tag:#omo/read"]);

	// Exported again after the note is deleted: its page goes, the person's own files stay.
	rewriteRecord(workspace.data, forgetNote(workspace.ledger.events, workspace.ledger.events.find((e) => e.kind === "note")!.id));
	const again = exportRecord({ data: workspace.data, to: vault });
	assert.equal(again.notes, 0);
	assert.equal(files(vault).filter((f) => f.includes("/notes/")).length, 0);
	assert.equal(read(vault, "mine/plans.md"), "my plans\n");
	assert.deepEqual(broken(vault), []);

	// Not inside a folder omo reads as sources.
	assert.throws(() => exportRecord({ data: workspace.data, to: join(other.root, "export") }), /not inside/);
	await session.dispose();
});

/** A PDF of slides: each page with the course's name at its head, a title in large type, and text. */
function slides(): string {
	const doc = new mupdf.PDFDocument();
	const font = doc.addSimpleFont(new mupdf.Font("Times-Roman"));
	const pages = [
		["The quantum state", "A system's state is a vector."],
		["Measurement", "Measuring gives one of the eigenvalues."],
		["", "A page of text alone, with nothing set larger."],
	];
	for (const [title, text] of pages) {
		const line = (size: number, y: number, words: string) => (words ? `BT /F1 ${size} Tf 72 ${y} Td (${words.replace(/'/g, "\\'")}) Tj ET` : "");
		const content = [line(10, 760, "Solid State Electronics 2026"), line(24, 700, title), line(14, 640, text), line(14, 620, "More of the text.")].join("\n");
		doc.insertPage(-1, doc.addPage([0, 0, 612, 792], 0, doc.addObject({ Font: { F1: font } }), content));
	}
	const root = temp("slides");
	writeFileSync(join(root, "slides.pdf"), doc.saveToBuffer("").asUint8Array());
	return root;
}

test("a PDF passage is named by its page's title, set in the largest type, and exported with the page itself", async () => {
	const root = slides();
	assert.deepEqual(pageTitles(readFileSync(join(root, "slides.pdf"))), ["The quantum state", "Measurement", undefined]);
	const workspace = await openWorkspace({ root, data: temp("data") });
	const at = (page: number) => {
		const file = `slides.pdf/p000${page}.txt`;
		const lines = readFileSync(join(workspace.room.dir, file), "utf8").split("\n");
		const line = lines.findIndex((l) => l.includes("text") || l.includes("vector")) + 1;
		return (workspace.catalog.snap({ file, startLine: line, endLine: line }) as { ref: Ref }).ref;
	};
	workspace.ledger.noteUnits(workspace.catalog, [at(1), at(3)]);
	workspace.ledger.recordQuery("what is a state?");
	workspace.ledger.recordRead(at(1));
	workspace.ledger.recordRead(at(3));
	const vault = temp("vault");
	const done = exportRecord({ data: workspace.data, to: vault, open: workspace });
	assert.equal(done.images, 2);
	const here = basename(workspace.root);
	const names = files(vault).filter((f) => f.startsWith(`${here}/passages/`));
	assert.deepEqual(names, [`${here}/passages/A page of text alone, with nothing set… (slides p.3).md`, `${here}/passages/The quantum state (slides p.1).md`]);
	const text = read(vault, names[1]);
	assert.match(text, /page: 1/);
	assert.match(text, /!\[\[[0-9a-f]{16}\.png\]\]/);
	assert.match(text, /> \[!quote\]- The text of the page there\n> A system's state is a vector\./);
	assert.deepEqual(broken(vault), []);

	// Exported into a vault of the person's own: its settings are theirs, so no graph colours are written.
	const own = temp("vault");
	mkdirSync(join(own, ".obsidian"));
	writeFileSync(join(own, ".obsidian", "app.json"), "{}");
	exportRecord({ data: workspace.data, to: join(own, "omo"), open: workspace });
	assert.ok(!existsSync(join(own, "omo", ".obsidian")));
	// A folder above with only graph settings, which Obsidian never opened as a vault, does not count as one.
	const loose = temp("home");
	mkdirSync(join(loose, ".obsidian"));
	writeFileSync(join(loose, ".obsidian", "graph.json"), "{}");
	exportRecord({ data: workspace.data, to: join(loose, "knowledge"), open: workspace });
	assert.ok(existsSync(join(loose, "knowledge", ".obsidian", "graph.json")));
});
