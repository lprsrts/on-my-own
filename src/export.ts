// The whole record as an Obsidian vault: a note for each source, passage, query and note, named by what it is and
// linked to the others with wikilinks, so Obsidian's graph view draws the understanding graph. Each folder omo has
// opened is a folder of the vault. Only the person's own words, the sources' own words and pointers go in, as
// everywhere in omo: a passage is named by the heading or slide title it sits under, never by model text.
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { type PassageState, Understanding } from "./graph.ts";
import { Ledger, type LedgerEvent, type Visit } from "./ledger.ts";
import { type Origin, Room } from "./room.ts";
import { pageTitles } from "./pdf.ts";
import { lineSpan, type Passage } from "./sources.ts";
import { listFolders } from "./store.ts";
import { Catalog, type Ref, refKey, sourceOfUnit } from "./units.ts";
import { isMarkdown, pageImage, queryTree, viewableImage } from "./view.ts";

/** What an export wrote. */
export interface Exported {
	/** The vault. */
	dir: string;
	folders: number;
	sources: number;
	passages: number;
	queries: number;
	notes: number;
	images: number;
}

/**
 * Where an export goes: the place given, as typed or as a folder dropped on the terminal comes (quoted, or with its
 * spaces escaped; ~ for home), else the place used last, else ~/omo-export.
 */
export function exportPlace(typed: string, last?: string): string {
	const place = typed.trim().replace(/^(['"])(.*)\1$/, "$2").replace(/\\ /g, " ");
	const expandHome = (p: string) => (p === "~" || p.startsWith("~/") ? homedir() + p.slice(1) : p);
	return resolve(expandHome(place || last || join(homedir(), "omo-export")));
}

/** What an export wrote, in words. */
export function exportedCounts(done: Exported): string {
	const n = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
	return [n(done.folders, "folder"), n(done.sources, "source"), n(done.passages, "passage"), n(done.queries, "query", "queries"), n(done.notes, "note"), n(done.images, "page image")].join(", ");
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

/** Each state as a tag, which Obsidian's graph view colours by and its search filters by. */
const TAG: Record<PassageState, string> = {
	understood: "omo/understood",
	walked: "omo/read",
	restated: "omo/restated",
	faded: "omo/faded",
	contradicted: "omo/contradicted",
	new: "omo/not-read",
};

/** The colours of the graph view, by tag, written only for a vault without graph settings of its own. */
const COLOURS: [tag: string, rgb: number][] = [
	["omo/understood", 0x3fb950],
	["omo/read", 0x58a6ff],
	["omo/restated", 0x39c5cf],
	["omo/faded", 0xd29922],
	["omo/contradicted", 0xf85149],
	["omo/next", 0xf0f6fc],
	["omo/not-read", 0x8b949e],
	["omo/query", 0xa371f7],
	["omo/note", 0xdb61a2],
	["omo/source", 0xe3b341],
];

/** A passage not yet read that a query's map offers now, all it needs being read or understood. */
const NEXT_TAG = "omo/next";
const NEXT_STATE = "next: all it needs is read or understood";
/** How many next steps of each query go in: the first the map offers, as omo would show them. */
const NEXT = 3;

const KINDS = [
	{ of: "supports", says: "says the same as your note" },
	{ of: "opposes", says: "says otherwise than your note" },
	{ of: "missing", says: "your note leaves it out" },
] as const;

/** A note name of plain words: what file systems or wikilinks do not take is made a space. */
const fileName = (name: string, max = 80): string => {
	const plain = name
		.replace(/[\\/:*?"<>|#^[\]{}\x00-\x1f]/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	if (plain.length <= max) return plain || "untitled";
	const cut = plain.slice(0, max);
	return `${cut.slice(0, cut.lastIndexOf(" ") > max / 2 ? cut.lastIndexOf(" ") : max).trim()}…`;
};

const day = (at: string) => new Date(at).toLocaleDateString("sv");
const time = (at: string) => new Date(at).toLocaleTimeString("sv").slice(0, 5);
/** A string as YAML reads it: plain when it can be, else quoted as JSON, whose quoting is YAML's. */
const yaml = (value: string | number) => (typeof value === "number" || /^[A-Za-z][\w/-]*$/.test(value) ? String(value) : JSON.stringify(value));
/** Properties as Obsidian shows them; a list, such as the tags, one item a line. */
const properties = (fields: Record<string, string | number | string[] | undefined>) => [
	"---",
	...Object.entries(fields).flatMap(([key, value]) => (value === undefined ? [] : Array.isArray(value) ? [`${key}:`, ...value.map((v) => `- ${yaml(v)}`)] : [`${key}: ${yaml(value)}`])),
	"---",
	"",
];
/** A wikilink to a note by its name, unique in the vault, shown as its name or as the text given. */
const wiki = (name: string, text?: string) => {
	const shown = text?.replace(/[[\]|\n]/g, " ").trim();
	return shown && shown !== name ? `[[${name}|${shown}]]` : `[[${name}]]`;
};
/**
 * Text as a block quote, line by line, under a callout title. Folded, Obsidian shows it closed: for the text read
 * from a PDF, which the page image shows better.
 */
const quote = (title: string, text: string, folded = false) =>
	[`> [!quote]${folded ? "-" : ""} ${title}`, ...text.split("\n").map((line) => (line ? `> ${line}` : ">"))].join("\n");
const quoted = (text: string) => text.split("\n").map((l) => (l ? `> ${l}` : ">")).join("\n");

/** A folder omo has opened, as the vault shows it. */
export interface Folder {
	key: string;
	name: string;
	root?: string;
	room?: Room;
	catalog?: Catalog;
	ledger: Ledger;
	tree: { visit: Visit; depth: number }[];
}

/** A passage of the vault: where it is, if a folder still has it, and its note. */
export interface Entry {
	ref: Ref;
	folder: Folder;
	p?: Passage;
	o?: Origin;
	name: string;
	source?: string;
}

/** The folder open in omo, whose room and catalog are already read. */
export interface Open {
	room: Room;
	catalog: Catalog;
}

/**
 * Your record as the vault and `omo record` show it: each folder omo has a history in, the passages you met there and
 * the next steps of its queries, named by the words they sit under, with where you stand, your notes and queries.
 * A passage met in more than one folder belongs to the first that met it, the open one first.
 */
export function readRecord(o: { data: string; open?: Open }) {
	const { data } = o;
	const record = new Ledger(data);
	const events = record.events;
	const openKey = o.open && basename(o.open.room.stateDir);
	// The open folder first, so a passage it shares with another folder is its.
	const known = listFolders(data, events)
		.filter((f) => f.queries > 0 || f.notes > 0 || f.key === openKey)
		.sort((a, b) => Number(b.key === openKey) - Number(a.key === openKey));

	const taken = new Set<string>();
	/** A path in the vault for a note with the first of these names no other note has; its name is the link to it. */
	const claim = (folder: string, ...names: string[]): string => {
		const free = (name: string) => !taken.has(name.toLowerCase());
		let name = names.find(free);
		for (let n = 2; !name; n++) name = [`${names[0]} ${n}`].find(free);
		taken.add(name.toLowerCase());
		return join(folder, `${name}.md`);
	};
	const nameOf = (path: string) => basename(path, ".md");

	const folders: Folder[] = known.map((f) => {
		const room = f.key === openKey ? o.open!.room : Room.stored(data, f.key, f.root);
		const catalog = f.key === openKey ? o.open!.catalog : room && new Catalog(room.dir, () => room.sources());
		const ledger = new Ledger(data, f.key);
		const name = fileName(f.root ? basename(f.root) : f.key);
		return { key: f.key, name, root: f.root, room, catalog, ledger, tree: queryTree(ledger.history()) };
	});
	const dirOf = new Map(folders.map((f) => [f, nameOf(claim("", f.name))]));

	// Edits to a source keep what was understood: the units of its old text are the units of its new.
	const aliases = new Map<string, string>();
	const quotes = record.quotes();
	for (const f of folders) for (const [from, to] of f.catalog?.aliases(quotes) ?? []) aliases.set(from, to);
	const understanding = Understanding.fromLedger(events, aliases);
	const quoteOf = new Map(quotes.map((q) => [q.id, q.exact]));
	// Where each source came from, by its id, for a passage whose source no folder has now.
	const sourcePlaces = new Map(events.flatMap((e) => (e.kind === "source" ? [[e.id, /^https?:/.test(e.place) ? webName(e.place) : basename(e.place)] as const] : [])));

	// The passages of your understanding: those you read, wrote on or were judged against, and then the next steps of
	// each query, the first its map offers now, all they need being read or understood. The rest of a map is the
	// guide's, not yours, and stays out. One met in two folders belongs to the first that met it.
	const entries = new Map<string, Entry>();
	const mappedUnder = new Map<string, string[]>();
	const nextFor = new Map<string, string[]>();
	const wanted: [Folder, Ref][] = [];
	for (const f of folders) {
		for (const { visit } of f.tree) {
			for (const e of visit.entries) {
				if (e.kind === "read") wanted.push([f, e.path]);
				if (e.kind === "note" && e.about) wanted.push([f, e.about]);
				if (e.kind === "judged") for (const ref of [...e.supports, ...e.opposes, ...e.missing]) wanted.push([f, ref]);
			}
		}
	}
	for (const f of folders) {
		const here = (ref: Ref) => f.catalog?.locate(ref) !== undefined;
		for (const { visit } of f.tree) {
			const map = f.ledger.pathsOf(visit.query.id);
			for (const ref of map) {
				const under = mappedUnder.get(refKey(ref)) ?? [];
				if (!under.includes(visit.query.id)) mappedUnder.set(refKey(ref), [...under, visit.query.id]);
			}
			for (const ref of understanding.fringe(map, undefined, { current: visit.query.id, available: here }).slice(0, NEXT)) {
				wanted.push([f, ref]);
				nextFor.set(refKey(ref), [...(nextFor.get(refKey(ref)) ?? []), visit.query.id]);
			}
		}
	}
	const titles = new Titles();
	const sources = new Map<string, { folder: Folder; name: string; href?: string; passages: Entry[] }>();
	for (const [met, ref] of wanted) {
		const key = refKey(ref);
		if (entries.has(key)) continue;
		const folder = met.catalog?.passage(ref) ? met : (folders.find((f) => f.catalog?.passage(ref)) ?? met);
		const p = folder.catalog?.passage(ref);
		const dir = dirOf.get(folder)!;
		if (!p || !folder.room) {
			// Its source is no longer in a folder: named by its first words, as the record quoted it.
			const words = firstWords(ref.map((unit) => quoteOf.get(unit) ?? "").join("\n"));
			const from = sourcePlaces.get(sourceOfUnit(ref[0])) ?? "a source";
			const sourceKey = `${folder.key} ${from}`;
			let source = sources.get(sourceKey);
			if (!source) sources.set(sourceKey, (source = { folder, name: nameOf(claim(join(dir, "sources"), fileName(from))), passages: [] }));
			const entry: Entry = { ref, folder, source: source.name, name: nameOf(claim(join(dir, "passages"), `${words} (${short(from)})`)) };
			entries.set(key, entry);
			source.passages.push(entry);
			continue;
		}
		const at = folder.room.describe(p.file);
		const place = at.kind === "pdf" ? at.label.slice(0, -` · page ${at.page}`.length) : at.kind === "web" ? webName(at.url) : at.label;
		const sourceKey = `${folder.key} ${place}`;
		let source = sources.get(sourceKey);
		if (!source) {
			const href = at.kind === "web" ? at.url : at.kind === "image" ? at.href : at.href.replace(/#.*$/, "");
			sources.set(sourceKey, (source = { folder, name: nameOf(claim(join(dir, "sources"), fileName(place))), href, passages: [] }));
		}
		const title = fileName(at.kind === "image" ? basename(at.label) : titles.of(p, at), 60);
		const where = at.kind === "pdf" ? `p.${at.page}` : at.kind === "text" ? `lines ${lineSpan(p.startLine, p.endLine)}` : "";
		const plain = `${title} (${short(place)}${at.kind === "pdf" ? ` ${where}` : ""})`;
		const entry: Entry = { ref, folder, p, o: at, source: source.name, name: nameOf(claim(join(dir, "passages"), plain, `${title} (${short(place)} ${where} lines ${lineSpan(p.startLine, p.endLine)})`)) };
		entries.set(key, entry);
		source.passages.push(entry);
	}
	const link = (ref: Ref) => {
		const entry = entries.get(refKey(ref));
		return entry ? wiki(entry.name) : "a passage";
	};

	// The guide's links between passages, both ways: what each needs first, and what needs it.
	const links = new Map([...entries.values()].map(({ ref }) => [refKey(ref), understanding.linksOf(ref)]));
	const neededBy = new Map<string, Ref[]>();
	for (const { ref } of entries.values()) {
		for (const need of links.get(refKey(ref))!.needs) {
			if (entries.has(refKey(need.ref))) neededBy.set(refKey(need.ref), [...(neededBy.get(refKey(need.ref)) ?? []), ref]);
		}
	}
	const stateOf = (ref: Ref) => (understanding.state(ref) === "new" && nextFor.has(refKey(ref)) ? NEXT_STATE : STATE[understanding.state(ref)]);
	const found = (agreement: number) => (agreement <= 1 ? "found once" : `found under ${agreement} queries`);

	// Queries and notes, each folder's, named before any is written so each note can link to the others.
	const queryName = new Map<string, string>();
	const noteName = new Map<string, string>();
	const queryText = new Map<string, string>();
	const verdicts = new Map<string, Set<string> | undefined>();
	/** The notes that say what each passage says, as you accepted: your understanding of it in your own words. */
	const inYourWords = new Map<string, Extract<LedgerEvent, { kind: "note" }>[]>();
	const notes = new Map<string, Extract<LedgerEvent, { kind: "note" }>>();
	const judgements: Extract<LedgerEvent, { kind: "judged" }>[] = [];
	for (const f of folders) {
		const dir = dirOf.get(f)!;
		for (const { visit } of f.tree) {
			queryName.set(visit.query.id, nameOf(claim(join(dir, "queries"), fileName(visit.query.text))));
			queryText.set(visit.query.id, visit.query.text);
			for (const e of visit.entries) {
				if (e.kind === "note") {
					noteName.set(e.id, nameOf(claim(join(dir, "notes"), fileName(e.text, 60))));
					notes.set(e.id, e);
				}
				if (e.kind === "judged") {
					const verdict = f.ledger.verdictOf(e.id);
					const rejected = verdict && new Set(verdict.rejects.map(refKey));
					verdicts.set(e.id, rejected);
					judgements.push(e);
				}
			}
		}
	}
	for (const j of judgements) {
		const rejected = verdicts.get(j.id);
		const note = notes.get(j.note);
		if (!rejected || !note) continue;
		for (const ref of j.supports) if (!rejected.has(refKey(ref))) inYourWords.set(refKey(ref), [...(inYourWords.get(refKey(ref)) ?? []), note]);
	}
	return { folders, dirOf, entries, sources, mappedUnder, nextFor, links, neededBy, found, stateOf, link, queryName, noteName, queryText, verdicts, inYourWords, notes, understanding, quoteOf };
}

export type RecordView = ReturnType<typeof readRecord>;

/** Where you stand with a folder's passages, as its note and `omo record` tell it, in this order. */
export const STANDING = [
	{ key: "understood", title: "Understood" },
	{ key: "walked", title: "Read, not yet in your own words" },
	{ key: "restated", title: "Covered by a passage stating the same" },
	{ key: "faded", title: "Understood before, now faded: worth reading again" },
	{ key: "contradicted", title: "Contradicted by a note you accepted" },
	{ key: "next", title: "Next" },
	{ key: "new", title: "Met in a judgement, not read" },
] as const;
export type Standing = (typeof STANDING)[number]["key"];

/** A folder's passages by where you stand with them: a passage not read that a query offers now is next. */
export function standing(r: Pick<RecordView, "entries" | "understanding" | "nextFor">, f: Folder): Map<Standing, Entry[]> {
	const by = new Map<Standing, Entry[]>(STANDING.map(({ key }) => [key, []]));
	for (const e of r.entries.values()) {
		if (e.folder !== f) continue;
		const state = r.understanding.state(e.ref);
		by.get(state === "new" && r.nextFor.has(refKey(e.ref)) ? "next" : state)!.push(e);
	}
	return by;
}

/**
 * Writes the whole record into `to` as an Obsidian vault: a folder for each folder omo has a history in, holding a
 * note for what you understand there, each source, each passage you met and each next step, each query and each note,
 * and the page images of PDF passages. Exporting again into the same place brings it up to date: its own files are
 * written again, and those it wrote before that are no longer in the record are removed. Nothing else there is
 * touched. It refuses a place inside a folder omo reads.
 */
export function exportRecord(o: { data: string; to: string; open?: Open }): Exported {
	const { folders, dirOf, entries, sources, mappedUnder, nextFor, links, neededBy, found, stateOf, link, queryName, noteName, queryText, verdicts, inYourWords, notes, understanding, quoteOf } = readRecord(o);
	mkdirSync(o.to, { recursive: true });
	const target = realpathSync.native(o.to);
	for (const f of folders) {
		const root = f.root && existsSync(f.root) ? realpathSync.native(f.root) : undefined;
		if (root && (target === root || target.startsWith(`${root}${sep}`))) throw new Error(`not inside ${root}: omo would read the export as sources`);
	}
	const written = new Map<string, string | Uint8Array>();
	const pathOf = (folder: Folder, kind: string, name: string) => join(dirOf.get(folder)!, kind, `${name}.md`);

	let images = 0;
	// Passages: the words, or the page itself for a PDF, where they are, their links, and what the record says of them.
	for (const entry of entries.values()) {
		const { ref, folder, p, o: at } = entry;
		const state = understanding.state(ref);
		const next = state === "new" && nextFor.has(refKey(ref));
		const fields: Record<string, string | number | string[] | undefined> = { title: entry.name, type: "passage", tags: ["omo/passage", next ? NEXT_TAG : TAG[state]], state: next ? NEXT_STATE : STATE[state] };
		const body: string[] = [];
		if (p && at) {
			fields.source = at.kind === "web" ? at.url : at.kind === "pdf" ? at.label.slice(0, -` · page ${at.page}`.length) : at.label;
			if (at.kind === "pdf") fields.page = at.page;
			fields.lines = lineSpan(p.startLine, p.endLine);
			const href = at.kind === "web" ? at.url : at.kind === "text" ? `${at.href}#L${p.startLine}` : at.href;
			body.push(`In ${wiki(entry.source!)}${at.kind === "pdf" ? `, page ${at.page}` : ""}, lines ${lineSpan(p.startLine, p.endLine)} · [open it where it is](${href})`, "");
			let image: string | undefined;
			if (at.kind === "pdf" && folder.room) {
				try {
					const drawn = pageImage(folder.room, { ...p, ref }, at);
					image = join(dirOf.get(folder)!, "assets", basename(drawn.file));
					written.set(image, drawn.png);
				} catch {}
			} else if (at.kind === "image") {
				const png = viewableImage(at.file);
				if (png) written.set((image = join(dirOf.get(folder)!, "assets", `${fileName(entry.name)}.png`)), png);
			}
			if (image) {
				images++;
				body.push(`![[${basename(image)}]]`, "");
			}
			body.push(quote(at.kind === "pdf" ? "The text of the page there" : "As it stands", p.text, image !== undefined));
		} else {
			body.push(quote("As it stood when you met it", ref.map((unit) => quoteOf.get(unit) ?? "").join("\n").trim()));
		}
		const words = inYourWords.get(refKey(ref)) ?? [];
		if (words.length) body.push("", "## In your own words", "", ...words.flatMap((n) => [quoted(n.text), `— ${wiki(noteName.get(n.id)!)}, ${day(n.at)}`, ""]));
		const own = links.get(refKey(ref))!;
		const relations = [
			...(entry.source ? [`- in ${wiki(entry.source)}`] : []),
			...own.needs.filter((n) => entries.has(refKey(n.ref))).map((n) => `- needs first ${link(n.ref)} (${found(n.agreement)})`),
			...(neededBy.get(refKey(ref)) ?? []).map((r) => `- needed by ${link(r)}`),
			...own.restates.filter((r) => entries.has(refKey(r.ref))).map((r) => `- states the same as ${link(r.ref)} (${found(r.agreement)})`),
			...(mappedUnder.get(refKey(ref)) ?? []).flatMap((q) => (queryName.has(q) ? [`- ${nextFor.get(refKey(ref))?.includes(q) ? "next step on the way" : "on the way"} to ${wiki(queryName.get(q)!)}`] : [])),
		];
		body.push(...(body.at(-1) === "" ? [] : [""]), "## Relations", "", ...relations);
		const record: string[] = [];
		for (const f of folders) {
			for (const { visit } of f.tree) {
				for (const e of visit.entries) {
					if (e.kind === "read" && refKey(e.path) === refKey(ref)) record.push(`- read ${day(e.at)} ${time(e.at)}, under ${wiki(queryName.get(visit.query.id)!)}`);
					if (e.kind === "note" && e.about && refKey(e.about) === refKey(ref)) record.push(`- your note ${wiki(noteName.get(e.id)!)} was written on it`);
					if (e.kind === "judged") {
						for (const kind of KINDS) {
							if (!e[kind.of].some((r) => refKey(r) === refKey(ref)) || !noteName.has(e.note)) continue;
							const kept = verdicts.get(e.id);
							const answer = kept === undefined ? "not answered" : kept.has(refKey(ref)) ? "you disagreed" : "you agreed";
							record.push(`- ${kind.says}: ${wiki(noteName.get(e.note)!)} (${answer})`);
						}
					}
				}
			}
		}
		body.push("", "## In your record", "", `- ${next ? NEXT_STATE : STATE[state]}`, ...record);
		written.set(pathOf(folder, "passages", entry.name), `${[...properties(fields), `# ${entry.name}`, "", ...body].join("\n")}\n`);
	}

	// Sources: where each is, and its passages in the order they stand in it.
	for (const source of sources.values()) {
		const order = (e: Entry) => [e.o?.kind === "pdf" ? e.o.page : 0, e.p?.startLine ?? 0];
		const passages = source.passages.sort((a, b) => order(a)[0] - order(b)[0] || order(a)[1] - order(b)[1]);
		const lines = [...properties({ title: source.name, type: "source", tags: ["omo/source"] }), `# ${source.name}`, ""];
		lines.push(source.href ? `[Open it where it is](${source.href})` : "No longer in the folder: its passages are as the record quoted them.", "");
		lines.push(`A source of ${wiki(dirOf.get(source.folder)!)}.`, "", "## Passages", "");
		for (const e of passages) lines.push(`- ${wiki(e.name)}${e.o?.kind === "pdf" ? ` · page ${e.o.page}` : ""} · ${stateOf(e.ref)}`);
		written.set(pathOf(source.folder, "sources", source.name), `${lines.join("\n")}\n`);
	}

	for (const f of folders) {
		// Notes: the person's own words, and what the judgement of them said, passage by passage.
		const judgementOf = new Map<string, Extract<LedgerEvent, { kind: "judged" }>>();
		for (const { visit } of f.tree) for (const e of visit.entries) if (e.kind === "judged") judgementOf.set(e.note, e);
		for (const { visit } of f.tree) {
			for (const note of visit.entries) {
				if (note.kind !== "note") continue;
				const name = noteName.get(note.id)!;
				const j = judgementOf.get(note.id);
				const lines = [...properties({ title: name, type: "note", tags: ["omo/note"], date: day(note.at) }), `# ${name}`, "", quoted(note.text), ""];
				lines.push(`Written ${day(note.at)} ${time(note.at)}.`, "", "## Relations", "", `- written under ${wiki(queryName.get(visit.query.id)!)}`);
				if (note.about) lines.push(`- written on ${link(note.about)}`);
				lines.push("", ...judgementLines(j, j && verdicts.get(j.id), link));
				written.set(pathOf(f, "notes", name), `${lines.join("\n")}\n`);
			}
		}

		// Queries: the way to each, its map, its detours, and what happened under it in order.
		for (const { visit } of f.tree) {
			const name = queryName.get(visit.query.id)!;
			const lines = [...properties({ title: name, type: "query", tags: ["omo/query"], date: day(visit.query.at) }), `# ${visit.query.text}`, ""];
			const relations = [`- asked in ${wiki(dirOf.get(f)!)}`];
			if (visit.query.parent && queryName.has(visit.query.parent)) relations.push(`- a detour on the way to ${wiki(queryName.get(visit.query.parent)!)}`);
			lines.push("## Relations", "", ...relations, "");
			const map = f.ledger.pathsOf(visit.query.id);
			if (map.length) {
				// Your way along it: the passages of the map you have met, and the next steps. The rest, not yet.
				const shown = map.filter((ref) => entries.has(refKey(ref)));
				lines.push("## Your way along its map", "", ...shown.map((ref) => `- ${link(ref)} · ${stateOf(ref)}`));
				if (shown.length < map.length) lines.push(`- and ${map.length - shown.length} more ${map.length - shown.length === 1 ? "passage" : "passages"} not reached yet`);
				lines.push("");
			}
			lines.push("## What happened", "");
			let shownDay = "";
			for (const e of visit.entries) {
				if (day(e.at) !== shownDay) lines.push(`### ${(shownDay = day(e.at))}`, "");
				if (e.kind === "read") lines.push(`- ${time(e.at)} read ${link(e.path)}`);
				else if (e.kind === "note") lines.push(`- ${time(e.at)} wrote ${wiki(noteName.get(e.id)!)}`);
				else lines.push(`- ${time(e.at)} judged ${noteName.has(e.note) ? wiki(noteName.get(e.note)!) : "a note"}: ${answerOf(e, verdicts.get(e.id))}`);
			}
			written.set(pathOf(f, "queries", name), `${lines.join("\n").trimEnd()}\n`);
		}

		// The folder's note: what you understand there, in your own words, what you have only read, what faded, what a
		// note of yours went against, and what is next; then your notes, queries and sources.
		const dir = dirOf.get(f)!;
		const lines = [...properties({ title: dir, type: "folder", tags: ["omo/folder"], path: f.root }), `# What I understand in ${dir}`, ""];
		if (f.root) lines.push(`\`${f.root}\``, "");
		const section = (title: string, these: Entry[], line: (e: Entry) => string) => {
			if (these.length) lines.push(`## ${title}`, "", ...these.map(line), "");
		};
		const stand = standing({ entries, understanding, nextFor }, f);
		for (const { key, title } of STANDING) {
			section(title, stand.get(key)!, (e) => {
				if (key === "next") return `- ${wiki(e.name)}, on the way to ${nextFor.get(refKey(e.ref))!.map((q) => wiki(queryName.get(q)!)).join(", ")}`;
				const words = key === "understood" ? (inYourWords.get(refKey(e.ref)) ?? []).map((n) => wiki(noteName.get(n.id)!)) : [];
				return `- ${wiki(e.name)}${words.length ? `, in your words: ${words.join(", ")}` : ""}`;
			});
		}
		const yours = f.tree.flatMap(({ visit }) => visit.entries.filter((e) => e.kind === "note"));
		if (yours.length) lines.push("## Your notes", "", ...yours.map((n) => `- ${wiki(noteName.get(n.id)!)} · ${day(n.at)}`), "");
		if (f.tree.length) {
			lines.push("## Queries", "");
			for (const { visit, depth } of f.tree) lines.push(`${"  ".repeat(depth)}- ${wiki(queryName.get(visit.query.id)!)} · ${day(visit.at)}`);
			lines.push("");
		}
		const own = [...sources.values()].filter((s) => s.folder === f);
		if (own.length) lines.push("## Sources", "", ...own.map((s) => `- ${wiki(s.name)} · ${s.passages.length} ${s.passages.length === 1 ? "passage" : "passages"}`), "");
		lines.push("## In the graph view", "", `Notes are tagged by what they are, and passages by where you stand with them: ${COLOURS.map(([tag]) => `#${tag}`).join(", ")}.`);
		written.set(join(dir, `${dir}.md`), `${lines.join("\n")}\n`);
	}

	// Written whole; what an earlier export wrote that is no longer in the record goes, and nothing else.
	const lower = new Set([...written.keys()].map((p) => p.toLowerCase()));
	const remove = (path: string) => {
		// On a disk that ignores case, a path written again in another case is the same file.
		if (lower.has(path.toLowerCase())) return;
		rmSync(join(target, path), { force: true });
		for (let dir = dirname(path); dir !== "."; dir = dirname(dir)) {
			try {
				rmdirSync(join(target, dir));
			} catch {
				break;
			}
		}
	};
	// An export of one folder, as omo first wrote it, listed its files in the folder's own directory.
	for (const entry of readdirSync(target, { withFileTypes: true })) {
		const old = join(entry.name, MANIFEST);
		if (!entry.isDirectory() || !existsSync(join(target, old))) continue;
		for (const path of readWritten(join(target, old))) remove(join(entry.name, path));
		rmSync(join(target, old));
	}
	const before = readWritten(join(target, MANIFEST));
	for (const [path, content] of written) {
		mkdirSync(dirname(join(target, path)), { recursive: true });
		writeFileSync(join(target, path), content);
	}
	for (const path of before) if (!written.has(path)) remove(path);
	writeFileSync(join(target, MANIFEST), `${JSON.stringify({ files: [...written.keys()].sort() }, null, 1)}\n`);
	colourGraph(target);
	return { dir: target, folders: folders.length, sources: sources.size, passages: entries.size, queries: queryName.size, notes: noteName.size, images };
}

/** Obsidian has opened this folder as a vault: it keeps its workspace or its settings there. */
const isVault = (dir: string) => existsSync(join(dir, ".obsidian", "workspace.json")) || existsSync(join(dir, ".obsidian", "app.json"));

/**
 * Colours Obsidian's graph view by the tags, in the vault at `place`, if its graph has no settings yet. A place inside
 * a vault Obsidian has opened is left alone, as is a vault whose graph has settings of its own.
 */
function colourGraph(place: string): void {
	for (let dir = dirname(place); dir !== dirname(dir); dir = dirname(dir)) if (isVault(dir)) return;
	const settings = join(place, ".obsidian", "graph.json");
	if (existsSync(settings)) return;
	mkdirSync(dirname(settings), { recursive: true });
	const colorGroups = COLOURS.map(([tag, rgb]) => ({ query: `tag:#${tag}`, color: { a: 1, rgb } }));
	writeFileSync(settings, `${JSON.stringify({ colorGroups, showTags: false }, null, 2)}\n`);
}

const answerOf = (j: Extract<LedgerEvent, { kind: "judged" }>, rejected: Set<string> | undefined) => {
	const count = j.supports.length + j.opposes.length + j.missing.length;
	return !count ? "nothing to check it against" : rejected === undefined ? "not answered" : rejected.size === 0 ? "you agreed with all of it" : `you disagreed with ${rejected.size} of ${count}`;
};

/** A judgement as lines: under a heading, each passage with what it says of the note and the person's answer. */
function judgementLines(j: Extract<LedgerEvent, { kind: "judged" }> | undefined, rejected: Set<string> | undefined, link: (ref: Ref) => string): string[] {
	if (!j) return ["## Judgement", "", "Not judged."];
	const answer = answerOf(j, rejected);
	const lines = ["## Judgement", "", `${answer[0].toUpperCase()}${answer.slice(1)}.`];
	if (j.supports.length + j.opposes.length + j.missing.length) lines.push("");
	for (const kind of KINDS) {
		for (const ref of j[kind.of]) {
			const mark = rejected === undefined ? "·" : rejected.has(refKey(ref)) ? "✗" : "✓";
			lines.push(`- ${mark} ${kind.says}: ${link(ref)}`);
		}
	}
	return lines;
}

/** A web page's name: its address without the scheme. */
const webName = (url: string) => {
	const parsed = URL.parse(url);
	return parsed ? `${parsed.host}${parsed.pathname === "/" ? "" : parsed.pathname}` : url;
};

/** A source's name, short, for a passage's name: its file name without the folders and the extension. */
const short = (place: string) => fileName(basename(place).replace(/\.[A-Za-z0-9]{1,5}$/, ""), 40);

/** The start of a text in plain words, for a passage with nothing better to be named by. */
function firstWords(text: string): string {
	const line = text.split("\n").map(plain).find((l) => /\p{L}/u.test(l)) ?? "";
	const words = line.split(" ");
	return fileName(words.length > 8 ? `${words.slice(0, 8).join(" ")}…` : line, 60);
}

/** A line without its Markdown marks: links as their text, no emphasis, no list or heading marks. */
const plain = (line: string) =>
	line
		.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/^\s*(#{1,6}|[-*+•]|\d+[.)])\s+/, "")
		.replace(/[*_`]+/g, "")
		.replace(/\s+/g, " ")
		.trim();

const MD_HEADING = /^#{1,6}\s+(.*?)[\s#]*$/;

/**
 * The words a passage sits under, in the source. In Markdown, the heading above it. In a PDF, the numbered section
 * heading above it on its page, else the page's title, set in its largest type. In a plain file, the nearest short line
 * standing alone above it. Without one, the passage's first words.
 */
class Titles {
	private files = new Map<string, string[]>();
	private pdfs = new Map<string, (string | undefined)[]>();

	of(p: Passage, at: Origin): string {
		const lines = this.lines(p.absPath);
		const top = Math.min(p.startLine, lines.length) - 1;
		if (at.kind === "web" || isMarkdown(p.file)) {
			for (let i = top; i >= 0; i--) {
				const heading = MD_HEADING.exec(lines[i]);
				if (heading && /\p{L}/u.test(heading[1])) return plain(heading[1]);
			}
		} else if (at.kind === "pdf") {
			for (let i = top; i >= 0; i--) if (this.standsAlone(lines, i) && /^\d+(\.\d+)*\.?\s+\p{L}/u.test(lines[i].trim())) return plain(lines[i]);
			const title = this.pdf(at.file)[at.page - 1];
			if (title) return plain(title);
		} else {
			for (let i = top; i >= 0; i--) if (this.standsAlone(lines, i)) return plain(lines[i]);
		}
		return firstWords(p.text);
	}

	private pdf(file: string): (string | undefined)[] {
		let titles = this.pdfs.get(file);
		if (!titles) {
			try {
				titles = pageTitles(readFileSync(file));
			} catch {
				titles = [];
			}
			this.pdfs.set(file, titles);
		}
		return titles;
	}

	private lines(file: string): string[] {
		let lines = this.files.get(file);
		if (!lines) {
			try {
				lines = readFileSync(file, "utf8").split("\n");
			} catch {
				lines = [];
			}
			this.files.set(file, lines);
		}
		return lines;
	}

	/** A short line of words between empty lines, not ending as a sentence or a list's lead does. */
	private standsAlone(lines: string[], i: number): boolean {
		const line = lines[i].trim();
		return (
			line.length > 2 &&
			line.length <= 80 &&
			/\p{L}{2}/u.test(line) &&
			!/[.,;:]$/.test(line) &&
			!/^[-*+•]\s/.test(line) &&
			(i === 0 || !lines[i - 1].trim()) &&
			(i + 1 >= lines.length || !lines[i + 1].trim())
		);
	}
}

function readWritten(file: string): string[] {
	try {
		const files = (JSON.parse(readFileSync(file, "utf8")) as { files?: unknown }).files;
		return Array.isArray(files) ? files.filter((f): f is string => typeof f === "string") : [];
	} catch {
		return [];
	}
}
