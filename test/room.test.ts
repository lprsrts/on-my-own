// Settings and the store in a new temporary folder, however the test is run: never the person's own.
import "./isolate.ts";
import assert from "node:assert/strict";
import { cpSync, globSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as mupdf from "mupdf";
import { Understanding } from "../src/graph.ts";
import { Ledger } from "../src/ledger.ts";
import { renderLines } from "../src/pdf.ts";
import { Room, surveyFolder, tooMuch } from "../src/room.ts";
import { resolvePassage } from "../src/sources.ts";
import { Catalog, type Ref } from "../src/units.ts";
import { textFragmentLink } from "../src/web.ts";

function makePdf(): Uint8Array {
	const doc = new mupdf.PDFDocument();
	const resources = doc.addObject({ Font: { F1: doc.addSimpleFont(new mupdf.Font("Helvetica")) } });
	const text = (lines: string[]) => `BT /F1 14 Tf 72 760 Td ${lines.map((l) => `(${l}) Tj 0 -24 Td`).join(" ")} ET`;
	doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, resources, text(["Charge", "Current is charge per second."])));
	doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, resources, text(["Power", "P = U * I"])));
	return doc.saveToBuffer("").asUint8Array();
}

const tempDir = () => mkdtempSync(join(tmpdir(), "omo-room-"));
const store = tempDir();

test("text files and PDFs get reading copies, and a PDF passage points back at its page", () => {
	const root = tempDir();
	writeFileSync(join(root, "notes.md"), "one\ntwo\n");
	writeFileSync(join(root, "slides.pdf"), makePdf());
	writeFileSync(join(root, "blob.bin"), Buffer.from([0, 1, 2]));

	const room = new Room(root, store);
	assert.equal(room.sync().sources, 2);

	const passage = resolvePassage(room.dir, { file: "slides.pdf/p0002.txt", startLine: 1, endLine: 3 });
	assert.match(passage.text, /Power\n\nP = U \* I/);
	const origin = room.describe(passage.file);
	assert.equal(origin.kind, "pdf");
	assert.equal(origin.kind === "pdf" && origin.page, 2);
	assert.equal(origin.label, "slides.pdf · page 2");

	const png = renderLines(readFileSync(join(root, "slides.pdf")), 2, 1, 3);
	assert.deepEqual([...png.subarray(1, 4)], [...Buffer.from("PNG")]);

	assert.equal(room.describe("notes.md").kind, "text");
	// A second sync with nothing changed keeps everything.
	assert.equal(new Room(root, store).sync().sources, 2);
});

test("the reading room is kept in the store, and nothing is written into the sources folder", () => {
	const root = tempDir();
	writeFileSync(join(root, "notes.md"), "one\n\ntwo\n");
	writeFileSync(join(root, "slides.pdf"), makePdf());
	const listing = () => globSync("**", { cwd: root }).map((f) => `${f}:${statSync(join(root, f)).mtimeMs}`).sort();
	const before = listing();
	const room = new Room(root, store);
	room.sync();
	assert.deepEqual(listing(), before);
	assert.ok(room.dir.startsWith(join(store, "folders")));
	assert.equal(statSync(room.stateDir).mode & 0o777, 0o700);
	assert.equal(statSync(join(room.dir, "notes.md")).mode & 0o777, 0o600);

	// A PDF page is cut into its text blocks.
	const catalog = new Catalog(room.dir, () => room.sources());
	assert.deepEqual(catalog.unitsOf("slides.pdf/p0002.txt").map((u) => [u.start, u.end]), [[1, 1], [3, 3]]);
	const [page1, page2] = room.sources().find((s) => s.views.length === 2)!.views.map((v) => catalog.unitsOf(v)[0].id);
	assert.equal(page1?.split(":")[0], page2?.split(":")[0]);
});

test("the same text in two folders is one source, and an edited file keeps its source", () => {
	const first = tempDir();
	writeFileSync(join(first, "slides.pdf"), makePdf());
	writeFileSync(join(first, "notes.md"), "Voltage is energy per charge.\n");
	const second = tempDir();
	cpSync(join(first, "slides.pdf"), join(second, "copy.pdf"));
	const a = new Room(first, store);
	a.sync();
	const b = new Room(second, store);
	b.sync(a.sources());
	const idOf = (room: Room, view: string) => room.sources().find((s) => s.views.includes(view))?.id;
	assert.equal(idOf(b, "copy.pdf/p0001.txt"), idOf(a, "slides.pdf/p0001.txt"));
	assert.notEqual(a.stateDir, b.stateDir);

	const id = idOf(a, "notes.md");
	writeFileSync(join(first, "notes.md"), "Voltage is the energy per unit charge.\n");
	const again = new Room(first, store);
	again.sync();
	assert.equal(idOf(again, "notes.md"), id);
	assert.notEqual(again.sources().find((s) => s.id === id)?.fingerprint, a.sources().find((s) => s.id === id)?.fingerprint);
});

test("a pointer follows its passage when lines are added above it or the passage is lightly edited", () => {
	const root = tempDir();
	const file = join(root, "notes.md");
	writeFileSync(file, "# Voltage\n\nVoltage is the energy per unit charge.\nOne volt is one joule per coulomb.\n");
	const room = new Room(root, store);
	room.sync();

	const ledger = new Ledger(tempDir());
	const before = new Catalog(room.dir, () => room.sources());
	const read = (before.snap({ file: "notes.md", startLine: 3, endLine: 4 }) as { ref: Ref }).ref;
	ledger.noteUnits(before, [read]);
	ledger.recordRead(read);

	writeFileSync(file, "# Preface\n\nNew text.\n\n# Voltage\n\nVoltage is the energy per unit of charge.\nOne volt is one joule per coulomb.\n");
	room.sync(ledger.sources());
	const after = new Catalog(room.dir, () => room.sources());
	const moved = { file: "notes.md", startLine: 7, endLine: 8 };
	const now = (after.snap(moved) as { ref: Ref }).ref;
	assert.notDeepEqual(now, read);
	const understanding = Understanding.fromLedger(ledger.events, after.aliases(ledger.quotes()));
	assert.deepEqual(after.locate(read), moved);
	assert.equal(understanding.state(now), "walked");
});

test("a web page is fetched once, kept, and turned into a reading copy without its navigation", async () => {
	const html = `<html><head><title>Ohm</title></head><body><nav>Menu Home About</nav><article><h1>Ohm's law</h1>
		<p>For an ohmic component the voltage across it is proportional to the current through it. ${"More text here. ".repeat(30)}</p>
		</article><footer>Imprint</footer></body></html>`;
	let hits = 0;
	const server = createServer((_req, res) => {
		hits++;
		res.setHeader("content-type", "text/html");
		res.end(html);
	}).listen(0);
	try {
		const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/ohm.html`;
		const root = tempDir();
		const room = new Room(root, store);
		const view = await room.addWeb(url);
		assert.equal(await room.addWeb(url), view);
		assert.equal(hits, 1);

		const text = readFileSync(join(room.dir, view), "utf8");
		assert.match(text, /proportional to the current/);
		assert.doesNotMatch(text, /Menu Home|Imprint/);
		const origin = room.describe(view);
		assert.deepEqual(origin, { kind: "web", label: url, url });
		// The copy survives a restart.
		assert.equal(new Room(root, store).sync().sources, 1);
	} finally {
		server.close();
	}
});

test("a web link opens at the passage", () => {
	assert.equal(
		textFragmentLink("https://example.com/a#top", "\n## Ohm's **law** holds\nnext"),
		"https://example.com/a#:~:text=Ohm's%20law%20holds",
	);
});

test("a web address with a #section is the same source as without", async () => {
	const html = `<html><head><title>Ohm</title></head><body><article><h1>Ohm's law</h1>
		<p>For an ohmic component the voltage across it is proportional to the current through it. ${"More text here. ".repeat(30)}</p>
		</article></body></html>`;
	let hits = 0;
	const server = createServer((_req, res) => {
		hits++;
		res.setHeader("content-type", "text/html");
		res.end(html);
	}).listen(0);
	try {
		const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/ohm.html`;
		const root = tempDir();
		const room = new Room(root, store);
		const view = await room.addWeb(`${url}#history`);
		assert.equal(await room.addWeb(url), view);
		assert.equal(await room.addWeb(`${url}#other`), view);
		assert.equal(hits, 1);
		assert.deepEqual(room.describe(view), { kind: "web", label: url, url });
	} finally {
		server.close();
	}
});

test("a manifest cut off by a crash is rebuilt", () => {
	const data = tempDir();
	const other = tempDir();
	writeFileSync(join(other, "other.md"), "two\n");
	const broken = new Room(other, data);
	broken.sync();
	writeFileSync(join(broken.stateDir, "room.json"), '{"local":{"oth');
	const reopened = new Room(other, data);
	assert.equal(reopened.sync().sources, 1);
});

test("a folder is surveyed before it is read: what is new or changed, by subfolder, without reading a file", () => {
	const root = tempDir();
	const data = tempDir();
	writeFileSync(join(root, "a.pdf"), makePdf());
	writeFileSync(join(root, "notes.txt"), "Charge is conserved.");
	// Not a PDF or an image and too big to be text, so not a source; left-out folders are not counted.
	writeFileSync(join(root, "disk.img"), Buffer.alloc(2_000_000, 1));
	for (const dir of [".git", "node_modules", "lectures", "photos"]) mkdirSync(join(root, dir));
	writeFileSync(join(root, ".git", "x.txt"), "x");
	writeFileSync(join(root, "node_modules", "y.txt"), "y");
	writeFileSync(join(root, "lectures", "one.pdf"), makePdf());
	writeFileSync(join(root, "lectures", "two.pdf"), makePdf());
	writeFileSync(join(root, "photos", "board.jpg"), "not really a photo");

	const first = surveyFolder(root, data);
	assert.deepEqual([first.files, first.pdfs, first.images, first.unchanged, first.more], [5, 3, 1, 0, false]);
	assert.deepEqual(first.parts.map((p) => [p.name, p.files, p.pdfs]), [["", 2, 1], ["lectures", 2, 2], ["photos", 1, 0]]);
	assert.equal(tooMuch(first), false);

	// Once read, only what changed is left; an image no model has read is still to read.
	new Room(root, data).sync();
	const again = surveyFolder(root, data);
	assert.deepEqual([again.files, again.unchanged], [1, 4]);

	// The limit is shared: the subfolders get what the folder's own three files leave, and one with no share has more.
	const cut = surveyFolder(root, tempDir(), 4);
	assert.deepEqual(cut.parts.map((p) => [p.name, p.files, p.more]), [["", 2, false], ["photos", 1, false], ["lectures", 0, true]]);
	assert.equal(cut.more, true);
	assert.equal(tooMuch({ ...cut, files: 1001 }), true);
	assert.equal(tooMuch({ ...cut, bytes: 600 * 1024 ** 2 }), true);
});

test("the survey offers the folders that hold the most PDFs, at any depth, none inside another", () => {
	const root = tempDir();
	const put = (dir: string, n: number) => {
		mkdirSync(join(root, dir), { recursive: true });
		for (let i = 0; i < n; i++) writeFileSync(join(root, dir, `${i}.pdf`), "%PDF");
	};
	put("dev/academic/lectures/fub", 5);
	put("dev/academic/lectures/fub/later", 3);
	put("dev/academic/literature", 4);
	put("Downloads", 6);
	put("dev/code/repo", 1);
	put("a/b/c/d/e", 2);
	const survey = surveyFolder(root, tempDir());
	assert.deepEqual(survey.sources, [
		{ path: "Downloads", pdfs: 6 },
		{ path: join("dev", "academic", "lectures", "fub"), pdfs: 8 },
		{ path: join("dev", "academic", "literature"), pdfs: 4 },
		{ path: join("a", "b", "c", "d", "e"), pdfs: 2 },
	]);
});
