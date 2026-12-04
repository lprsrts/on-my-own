// A folder's record as Markdown files, for reading it outside omo: as a vault in Obsidian, or in any Markdown viewer.
// Only the person's own words, the sources' own words and pointers go in, as everywhere in omo: no model text.
// Links are ordinary Markdown links with relative paths, so they work in any viewer, and Obsidian draws its graph and
// backlinks from them.
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import type { PassageState } from "./graph.ts";
import type { LedgerEvent } from "./ledger.ts";
import type { Workspace } from "./session.ts";
import { lineSpan, type Passage } from "./sources.ts";
import { type Ref, refKey, sourceOfUnit } from "./units.ts";
import { isMarkdown, origin, pageImage, queryTree, recordLine, viewableImage } from "./view.ts";

/** What an export wrote. */
export interface Exported {
	/** The folder's directory in the vault. */
	dir: string;
	queries: number;
	notes: number;
	passages: number;
	images: number;
}

/** Lists the files an export wrote, so the next one into the same place removes only its own that are gone. */
const MANIFEST = ".omo-export.json";

const STATE: Record<PassageState, string> = {
	understood: "understood",
	walked: "read, not yet shown in your own words",
	restated: "covered by a passage stating the same",
	faded: "understood before, now faded",
	contradicted: "contradicted by a note you accepted",
	new: "not read",
};

const KINDS = [
	{ of: "supports", says: "says the same as your note" },
	{ of: "opposes", says: "says otherwise than your note" },
	{ of: "missing", says: "your note leaves it out" },
] as const;

/** A file name of plain words: what file systems or Markdown links do not take is made a space. */
const fileName = (name: string, max = 80): string =>
	name
		.replace(/[\\/:*?"<>|#^[\]{}\x00-\x1f]/g, " ")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, max)
		.trim() || "untitled";

const day = (at: string) => new Date(at).toLocaleDateString("sv");
const time = (at: string) => new Date(at).toLocaleTimeString("sv").slice(0, 5);
/** A string as YAML reads it: JSON's quoting is YAML's. */
const yaml = (value: string | number) => (typeof value === "number" ? String(value) : JSON.stringify(value));
/**
 * Text as a block quote, line by line, under a callout title (a plain quote outside Obsidian). Folded, Obsidian shows
 * it closed: for the text read from a PDF, which the page image shows better.
 */
const quote = (title: string, text: string, folded = false) =>
	[`> [!quote]${folded ? "-" : ""} ${title}`, ...text.split("\n").map((line) => (line ? `> ${line}` : ">"))].join("\n");

/**
 * Writes the open folder's record into `to`, in a directory named for the folder: a page for the folder, one for
 * each query, each note and each passage met, and the page images of PDF passages. Exporting again into the same
 * place brings it up to date: its own files are written again, and those it wrote before that are no longer in the
 * record are removed. Nothing else there is touched. It refuses a place inside the folder, which omo would read.
 */
export function exportFolder(workspace: Workspace, to: string): Exported {
	const { root, room, ledger, catalog, understanding } = workspace;
	mkdirSync(to, { recursive: true });
	const realRoot = realpathSync.native(root);
	const target = realpathSync.native(to);
	if (target === realRoot || target.startsWith(`${realRoot}${sep}`)) throw new Error("not inside the folder: omo would read the export as sources");
	const name = fileName(basename(realRoot));
	const dir = join(target, name);

	const written = new Map<string, string | Uint8Array>();
	const taken = new Set<string>();
	/** A path in the export no other page has, for a page with this name. */
	const claim = (folder: string, base: string): string => {
		let path = join(folder, `${base}.md`);
		for (let n = 2; taken.has(path.toLowerCase()); n++) path = join(folder, `${base} ${n}.md`);
		taken.add(path.toLowerCase());
		return path;
	};
	/** A Markdown link from one page to another, by their paths in the export. */
	const link = (from: string, path: string, text: string) => {
		const href = relative(dirname(from), path).split(sep).join("/");
		return `[${text.replace(/[[\]]/g, "")}](${encodeURI(href).replace(/\(/g, "%28").replace(/\)/g, "%29")})`;
	};

	const visits = ledger.history();
	const tree = queryTree(visits);
	const events = ledger.events;
	const verdicts = new Map<string, Set<string> | undefined>();
	for (const e of events) if (e.kind === "judged") verdicts.set(e.id, ledger.verdictOf(e.id) && new Set(ledger.verdictOf(e.id)!.rejects.map(refKey)));

	// Pages: one per query, note and passage, named before any is written so each can link to the others.
	const queryPage = new Map(tree.map(({ visit }) => [visit.query.id, claim("Queries", `${day(visit.at)} ${fileName(visit.query.text, 60)}`)]));
	const notes = visits.flatMap((v) => v.entries.filter((e): e is Extract<LedgerEvent, { kind: "note" }> => e.kind === "note").map((note) => ({ note, query: v })));
	const notePage = new Map(notes.map(({ note }) => [note.id, claim("Notes", `${day(note.at)} ${fileName(note.text, 50)}`)]));
	const judgements = visits.flatMap((v) => v.entries.filter((e): e is Extract<LedgerEvent, { kind: "judged" }> => e.kind === "judged"));
	const judgementOf = new Map(judgements.map((j) => [j.note, j]));

	// Every passage met: read, or in a judgement, or written about.
	const met = new Map<string, Ref>();
	const meet = (ref: Ref) => met.set(refKey(ref), ref);
	for (const v of visits) {
		for (const e of v.entries) {
			if (e.kind === "read") meet(e.path);
			if (e.kind === "note" && e.about) meet(e.about);
			if (e.kind === "judged") for (const ref of [...e.supports, ...e.opposes, ...e.missing]) meet(ref);
		}
	}
	const quotes = new Map(ledger.quotes().map((q) => [q.id, q.exact]));
	const sourceNames = new Map(events.flatMap((e) => (e.kind === "source" ? [[e.id, e.name] as const] : [])));
	const passages = new Map(
		[...met].map(([key, ref]) => {
			const p = catalog.passage(ref);
			return [key, { ref, p, path: claim("Passages", p ? passageName(workspace, p) : `${fileName(sourceNames.get(sourceOfUnit(ref[0])) ?? "a source")} (no longer in the folder)`) }] as const;
		}),
	);
	const passageLink = (from: string, ref: Ref) => {
		const entry = passages.get(refKey(ref));
		return entry ? link(from, entry.path, basename(entry.path, ".md")) : "a passage";
	};

	let images = 0;
	/** The image of each passage that has one, by its path in the export. */
	const imageOf = new Map<string, string>();
	const embed = (from: string, asset: string, text: string) => `![${text}](${encodeURI(relative(dirname(from), asset).split(sep).join("/"))})`;
	// Passages: the words, or the page itself for a PDF, with where they are and what the record says of them.
	for (const { ref, p, path } of passages.values()) {
		const state = understanding.state(ref);
		const lines: string[] = ["---", "omo: passage", `state: ${yaml(STATE[state])}`];
		const body: string[] = [];
		if (p) {
			const from = origin(room, p);
			lines.push(`source: ${yaml(from.kind === "web" ? from.url : from.label)}`, `lines: ${yaml(lineSpan(p.startLine, p.endLine))}`);
			if (from.kind === "pdf") lines.push(`page: ${from.page}`);
			lines.push("---", "", `# ${basename(path, ".md")}`, "");
			const href = from.kind === "web" ? from.url : from.kind === "text" ? `${from.href}#L${p.startLine}` : from.href;
			body.push(`[Open it where it is](${href})`, "");
			if (from.kind === "pdf") {
				try {
					const image = pageImage(room, { ...p, ref }, from);
					const asset = join("assets", basename(image.file));
					written.set(asset, image.png);
					imageOf.set(refKey(ref), asset);
					images++;
					body.push(embed(path, asset, basename(path, ".md")), "");
				} catch {}
			} else if (from.kind === "image") {
				const png = viewableImage(from.file);
				if (png) {
					const asset = join("assets", `${fileName(basename(path, ".md"))}.png`);
					written.set(asset, png);
					imageOf.set(refKey(ref), asset);
					images++;
					body.push(embed(path, asset, basename(path, ".md")), "");
				}
			}
			body.push(quote(from.kind === "pdf" ? "The text of the page there" : isMarkdown(p.file) ? "As written" : "As it stands", p.text, imageOf.has(refKey(ref))));
		} else {
			lines.push("---", "", `# ${basename(path, ".md")}`, "");
			body.push(quote("As it stood when you met it", ref.map((unit) => quotes.get(unit) ?? "").join("\n").trim()));
		}
		body.push("", "## In your record", "", `- ${STATE[state]}`);
		for (const v of visits) {
			for (const e of v.entries) {
				if (e.kind === "read" && refKey(e.path) === refKey(ref)) body.push(`- read ${day(e.at)} ${time(e.at)}, under ${link(path, queryPage.get(v.query.id)!, v.query.text)}`);
				if (e.kind === "note" && e.about && refKey(e.about) === refKey(ref)) body.push(`- your note ${link(path, notePage.get(e.id)!, e.text.slice(0, 60))} was written on it`);
				if (e.kind === "judged") {
					for (const kind of KINDS) {
						if (!e[kind.of].some((r) => refKey(r) === refKey(ref))) continue;
						const page = notePage.get(e.note);
						const kept = verdicts.get(e.id);
						const answer = kept === undefined ? "not answered" : kept.has(refKey(ref)) ? "you disagreed" : "you agreed";
						if (page) body.push(`- ${kind.says}: ${link(path, page, basename(page, ".md"))} (${answer})`);
					}
				}
			}
		}
		written.set(path, `${[...lines, ...body].join("\n")}\n`);
	}

	// Notes: the person's own words, and what the judgement of them said, passage by passage.
	for (const { note, query } of notes) {
		const path = notePage.get(note.id)!;
		const j = judgementOf.get(note.id);
		const kept = j && verdicts.get(j.id);
		const lines = ["---", "omo: note", `date: ${yaml(day(note.at))}`, `query: ${yaml(query.query.text)}`, "---", "", `# ${basename(path, ".md")}`, ""];
		lines.push(note.text.split("\n").map((l) => (l ? `> ${l}` : ">")).join("\n"), "");
		lines.push(`Written ${day(note.at)} ${time(note.at)}, under ${link(path, queryPage.get(query.query.id)!, query.query.text)}.`);
		if (note.about) lines.push(`On ${passageLink(path, note.about)}.`);
		lines.push("", ...judgementLines(path, j, kept, passageLink));
		written.set(path, `${lines.join("\n")}\n`);
	}

	// Queries: the way to each, its detours, and what happened under it in order, the passages read in full.
	for (const { visit } of tree) {
		const path = queryPage.get(visit.query.id)!;
		const trail = ledger.trail(visit.query.id);
		const detours = tree.filter(({ visit: d }) => d.query.parent === visit.query.id);
		const lines = ["---", "omo: query", `date: ${yaml(day(visit.at))}`, "---", "", `# ${visit.query.text}`, ""];
		if (trail.length > 1) lines.push(`A detour on the way: ${trail.map((q) => (q.id === visit.query.id ? q.text : link(path, queryPage.get(q.id) ?? path, q.text))).join(" › ")}`, "");
		if (detours.length) lines.push(`Detours from it: ${detours.map(({ visit: d }) => link(path, queryPage.get(d.query.id)!, d.query.text)).join(", ")}`, "");
		let shownDay = "";
		for (const e of visit.entries) {
			if (day(e.at) !== shownDay) {
				shownDay = day(e.at);
				lines.push(`## ${shownDay}`, "");
			}
			if (e.kind === "read") {
				const entry = passages.get(refKey(e.path));
				lines.push(`### ${time(e.at)} read ${passageLink(path, e.path)}`, "");
				const image = imageOf.get(refKey(e.path));
				if (image) lines.push(embed(path, image, basename(entry!.path, ".md")), "");
				if (entry?.p) lines.push(quote(image ? "Its text" : basename(entry.path, ".md"), entry.p.text, image !== undefined), "");
			} else if (e.kind === "note") {
				lines.push(`### ${time(e.at)} ${link(path, notePage.get(e.id)!, "your note")}`, "");
				lines.push(e.text.split("\n").map((l) => (l ? `> ${l}` : ">")).join("\n"), "");
			} else {
				lines.push(`### ${time(e.at)} judgement of your note`, "", ...judgementLines(path, e, verdicts.get(e.id), passageLink).slice(1), "");
			}
		}
		written.set(path, `${lines.join("\n")}\n`);
	}

	// The folder's page: where it is, its numbers, its queries as a tree, its notes, its passages by where you stand.
	const index = `${name}.md`;
	const lines = ["---", "omo: folder", `path: ${yaml(realRoot)}`, `exported: ${yaml(new Date().toISOString())}`, "---", "", `# ${name}`, ""];
	lines.push(`\`${realRoot}\``, "", `Your record, as /record shows it: ${recordLine(ledger, understanding)}`, "", "## Queries", "");
	for (const { visit, depth } of tree) {
		const reads = visit.entries.filter((e) => e.kind === "read").length;
		const noted = visit.entries.filter((e) => e.kind === "note").length;
		lines.push(`${"  ".repeat(depth)}- ${link(index, queryPage.get(visit.query.id)!, visit.query.text)} · ${day(visit.at)} · ${reads} read, ${noted} ${noted === 1 ? "note" : "notes"}`);
	}
	if (notes.length) {
		lines.push("", "## Your notes", "");
		for (const { note } of notes) lines.push(`- ${link(index, notePage.get(note.id)!, basename(notePage.get(note.id)!, ".md"))}`);
	}
	lines.push("", "## Passages", "");
	for (const state of Object.keys(STATE) as PassageState[]) {
		const these = [...passages.values()].filter(({ ref }) => understanding.state(ref) === state);
		if (!these.length) continue;
		lines.push(`### ${STATE[state][0].toUpperCase()}${STATE[state].slice(1)}`, "", ...these.map(({ path }) => `- ${link(index, path, basename(path, ".md"))}`), "");
	}
	written.set(index, `${lines.join("\n").trimEnd()}\n`);

	// Written whole; what an earlier export wrote that is no longer in the record goes, and nothing else.
	const before = readWritten(join(dir, MANIFEST));
	for (const [path, content] of written) {
		mkdirSync(dirname(join(dir, path)), { recursive: true });
		writeFileSync(join(dir, path), content);
	}
	for (const path of before) if (!written.has(path)) rmSync(join(dir, path), { force: true });
	writeFileSync(join(dir, MANIFEST), `${JSON.stringify({ files: [...written.keys()].sort() }, null, 1)}\n`);
	return { dir, queries: tree.length, notes: notes.length, passages: passages.size, images };
}

/** A judgement as lines: under a heading, each passage with what it says of the note and the person's answer. */
function judgementLines(from: string, j: Extract<LedgerEvent, { kind: "judged" }> | undefined, rejected: Set<string> | undefined, passageLink: (from: string, ref: Ref) => string): string[] {
	if (!j) return ["## Judgement", "", "Not judged."];
	const count = j.supports.length + j.opposes.length + j.missing.length;
	if (!count) return ["## Judgement", "", "Nothing to check it against."];
	const answer = rejected === undefined ? "not answered" : rejected.size === 0 ? "you agreed with all of it" : `you disagreed with ${rejected.size} of ${count}`;
	const lines = ["## Judgement", "", `${answer[0].toUpperCase()}${answer.slice(1)}.`, ""];
	for (const kind of KINDS) {
		for (const ref of j[kind.of]) {
			const mark = rejected === undefined ? "·" : rejected.has(refKey(ref)) ? "✗" : "✓";
			lines.push(`- ${mark} ${kind.says}: ${passageLink(from, ref)}`);
		}
	}
	return lines;
}

/** A passage's page name: where it is in the folder, as omo shows it, with its lines. */
function passageName(workspace: Workspace, p: Passage): string {
	const from = origin(workspace.room, p);
	const lines = lineSpan(p.startLine, p.endLine);
	if (from.kind === "web") {
		const url = URL.parse(from.url);
		return fileName(`${url ? `${url.host}${url.pathname}` : from.url} ${lines}`);
	}
	return fileName(from.kind === "text" ? `${from.label} ${lines}` : `${from.label} lines ${lines}`);
}

function readWritten(file: string): string[] {
	try {
		const files = (JSON.parse(readFileSync(file, "utf8")) as { files?: unknown }).files;
		return Array.isArray(files) ? files.filter((f): f is string => typeof f === "string") : [];
	} catch {
		return [];
	}
}
