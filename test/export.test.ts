import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { test } from "node:test";
import { exportFolder } from "../src/export.ts";
import { forgetNote, rewriteRecord } from "../src/ledger.ts";
import { openWorkspace } from "../src/session.ts";
import type { Ref } from "../src/units.ts";
import { calls, fauxSession, passage, pdfFolder, temp } from "./faux.ts";

const series = passage("series.md", "In a series circuit, the current that flows through each");
const voltageLaw = passage("kirchhoff.md", "Kirchhoff's second law");
const ohm = passage("ohm.md", "**Ohm's law** states that");

/** Every file under a directory, relative to it. */
const files = (dir: string): string[] =>
	readdirSync(dir, { recursive: true, withFileTypes: true })
		.filter((e) => e.isFile())
		.map((e) => relative(dir, join(e.parentPath, e.name)))
		.sort();

/** The links of the Markdown pages that point at a file of the export but at nothing there. */
function broken(dir: string): string[] {
	return files(dir)
		.filter((f) => f.endsWith(".md"))
		.flatMap((f) =>
			[...readFileSync(join(dir, f), "utf8").matchAll(/\]\(([^)]+)\)/g)]
				.map((m) => m[1])
				.filter((href) => !/^[a-z]+:/.test(href))
				.filter((href) => !existsSync(join(dir, dirname(f), decodeURI(href))))
				.map((href) => `${f} → ${href}`),
		);
}

test("a folder's record is written as Markdown pages: the folder, each query, note and passage, linked to each other", async () => {
	const { workspace, session, faux } = await fauxSession();
	const ref = (p: typeof ohm) => (workspace.catalog.snap({ file: p.file, startLine: p.start_line, endLine: p.end_line }) as { ref: Ref }).ref;
	session.recordMap("Why do series resistors add?", { paths: [ref(series), ref(voltageLaw), ref(ohm)], needs: [], restates: [] });
	session.read(ref(ohm));
	session.recordMap("what is a volt?", { paths: [ref(voltageLaw)], needs: [], restates: [] });
	session.read(ref(voltageLaw));
	faux.setResponses([calls(["judge_claim", { supports: [voltageLaw], contradicts: [], missing: [series] }])]);
	await session.note("Around a loop the voltages add to zero.", { approve: async () => [ref(series)] });

	const vault = temp("vault");
	// Something of the person's own in the vault stays.
	mkdirSync(join(vault, "mine"));
	writeFileSync(join(vault, "mine", "plans.md"), "my plans\n");
	const done = exportFolder(workspace, vault);
	assert.deepEqual({ ...done, dir: basename(dirname(done.dir)) }, { dir: basename(vault), queries: 2, notes: 1, passages: 3, images: 0 });
	const name = basename(done.dir);
	const written = files(done.dir);
	assert.ok(written.includes(`${name}.md`));
	assert.equal(written.filter((f) => f.startsWith("Queries/")).length, 2);
	assert.equal(written.filter((f) => f.startsWith("Notes/")).length, 1);
	assert.equal(written.filter((f) => f.startsWith("Passages/")).length, 3);
	assert.ok(written.includes("Passages/ohm.md 3.md"));
	assert.deepEqual(broken(done.dir), []);

	const index = readFileSync(join(done.dir, `${name}.md`), "utf8");
	assert.match(index, /^---\nomo: folder\npath: ".*"\n/);
	// The tree of queries: the detour under the query it was typed on the way to.
	assert.match(index, /- \[Why do series resistors add\?\]\(Queries\/.*\n {2}- \[what is a volt\?\]\(Queries\//);
	assert.match(index, /### Understood\n\n- \[kirchhoff\.md 32\]/);

	const note = readFileSync(join(done.dir, written.find((f) => f.startsWith("Notes/"))!), "utf8");
	assert.match(note, /> Around a loop the voltages add to zero\./);
	assert.match(note, /You disagreed with 1 of 2\./);
	assert.match(note, /- ✓ says the same as your note: \[kirchhoff\.md 32\]/);
	assert.match(note, /- ✗ your note leaves it out: \[series\.md \d+\]/);

	const detour = readFileSync(join(done.dir, written.find((f) => f.startsWith("Queries/") && f.includes("what is a volt"))!), "utf8");
	assert.match(detour, /A detour on the way: \[Why do series resistors add\?\]\(.*\) › what is a volt\?/);
	// The passage read is there in full, quoted as it stands.
	assert.match(detour, /> \[!quote\] kirchhoff\.md 32\n> .*Kirchhoff's second law/);

	const read = readFileSync(join(done.dir, "Passages", "ohm.md 3.md"), "utf8");
	assert.match(read, /state: "read, not yet shown in your own words"/);
	assert.match(read, /\[Open it where it is\]\(file:\/\/.*ohm\.md#L3\)/);
	assert.match(read, /- read \d{4}-\d\d-\d\d \d\d:\d\d, under \[Why do series resistors add\?\]/);

	// Exported again after the note is deleted: its page goes, the person's own file stays.
	rewriteRecord(workspace.data, forgetNote(workspace.ledger.events, workspace.ledger.events.find((e) => e.kind === "note")!.id));
	const again = exportFolder(await openWorkspace({ root: workspace.root, data: workspace.data }), vault);
	assert.equal(again.notes, 0);
	assert.equal(files(done.dir).filter((f) => f.startsWith("Notes/")).length, 0);
	assert.equal(readFileSync(join(vault, "mine", "plans.md"), "utf8"), "my plans\n");
	assert.deepEqual(broken(done.dir), []);

	// Not inside the folder, which omo would read as sources.
	assert.throws(() => exportFolder(workspace, join(workspace.root, "export")), /not inside the folder/);
	await session.dispose();
});

test("a PDF passage is exported with the page itself", async () => {
	const workspace = await openWorkspace({ root: pdfFolder(), data: temp("data") });
	const ref = (workspace.catalog.snap({ file: "ohm.pdf/p0001.txt", startLine: 1, endLine: 2 }) as { ref: Ref }).ref;
	workspace.ledger.noteUnits(workspace.catalog, [ref]);
	workspace.ledger.recordQuery("what is ohm's law?");
	workspace.ledger.recordRead(ref);
	const done = exportFolder(workspace, temp("vault"));
	assert.equal(done.images, 1);
	const page = files(done.dir).find((f) => f.startsWith("Passages/"))!;
	assert.match(page, /^Passages\/ohm\.pdf · page 1 lines 1-\d\.md$/);
	const text = readFileSync(join(done.dir, page), "utf8");
	assert.match(text, /page: 1/);
	assert.match(text, /!\[ohm\.pdf · page 1 lines 1-\d\]\(\.\.\/assets\/[0-9a-f]{16}\.png\)/);
	assert.match(text, /> \[!quote\]- The text of the page there\n> Ohm's law states/);
	assert.deepEqual(broken(done.dir), []);
});
