// The person's one append-only record, in their store: what they asked, were shown, read and wrote in their own
// words, across every folder they open. Pointers are refs: unit ids, which outlive edits to the sources.
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, truncateSync } from "node:fs";
import { join } from "node:path";
import type { Need, PassageState, Restate, Understanding } from "./graph.ts";
import type { ThinkingLevel } from "./models.ts";
import type { SourceRecord } from "./room.ts";
import { type Anchor, locatorId } from "./sources.ts";
import { type Catalog, NORM, type Ref, sourceOfUnit } from "./units.ts";

/** The record's format. A record in another format is refused, never read in part. */
export const LEDGER_VERSION = 4;
/** Most queries, notes and judgements told to the guide with each task. Older ones are reached through search_map. */
export const FOR_GUIDE_ENTRIES = 30;
/** How much of a passage outside the folder the guide is shown: enough to tell what it is about. */
const ELSEWHERE_QUOTE = 200;

/** What a task's model calls used. Cost is in dollars, at catalog prices unless the provider bills. */
export interface Usage {
	calls: number;
	input: number;
	output: number;
	cost: number;
}

/** One of the person's files a transcription read: its copy in the store, its name then, its type and size, the text. */
export interface Capture {
	/** Relative to the store: captures/<sha256><ending>. */
	stored: string;
	name: string;
	mimeType: string;
	bytes: number;
	/** What the model read in it. */
	text: string;
}

/** What a task ran on and used: model as "provider/id". Absent in events from before they were recorded. */
interface Spent {
	usage?: Usage;
	model?: string;
	thinking?: ThinkingLevel;
}

/** One query in the open folder and what was done under it, in order. */
export interface Visit {
	query: Extract<LedgerEvent, { kind: "query" }>;
	at: string;
	entries: Extract<LedgerEvent, { kind: "read" | "note" | "judged" }>[];
}

export type LedgerEvent =
	// The first line: the format, and the normalization unit ids were made with.
	| { kind: "ledger"; at: string; v: number; norm: number }
	// A source as first seen with this text: where it is (a real path or an address) and its path in the folder.
	| { kind: "source"; at: string; id: string; fingerprint: string; place: string; name: string }
	// A unit's text when it was first pointed at, so it can be found again after the source is edited.
	| ({ kind: "unit"; at: string; id: string } & Anchor)
	// What the person typed to search for, in the folder it was typed in (the folder's key in the store). The same text
	// typed again in the same folder is the same query: the event is written again with its id, so it is current again.
	// parent: the query this one is a detour of, typed while that one still had passages to read. A query keeps the
	// parent it was first typed under.
	| { kind: "query"; at: string; id: string; text: string; folder?: string; parent?: string }
	// What the hidden guide proposed: passages bearing on the query, which passages each one needs first, and
	// passages elsewhere that state the same idea. Links search_map had just shown the guide are marked seen.
	| ({ kind: "mapped"; at: string; query?: string; paths: Ref[]; needs: Need[]; restates?: Restate[] } & Spent)
	// What was actually put on screen.
	| { kind: "offered"; at: string; paths: Ref[] }
	| { kind: "read"; at: string; path: Ref; query?: string }
	// The person's own words.
	// from: the transcription the note was confirmed from; edited: the person changed its text before keeping it;
	// about: the passage they wrote it on, such as one they say they already know.
	| { kind: "note"; at: string; id: string; text: string; query?: string; from?: string; edited?: boolean; about?: Ref }
	// Files read by a model, each kept in the store under captures/ by its hash with the text the model gave. Notes are
	// shown to the person to check and are not their words until they keep them as a note; a source's text is the
	// reading copy the guide searches, never shown.
	| ({ kind: "transcribed"; at: string; id: string; of: "note" | "source"; files: Capture[] } & Spent)
	// The hidden guide's judgement of a note, as pointers only: passages that support it, that it contradicts, and that
	// cover something it needed but left out. A proposal: it counts only as the person's verdict on it says.
	| ({ kind: "judged"; at: string; id: string; note: string; supports: Ref[]; opposes: Ref[]; missing: Ref[]; query?: string } & Spent)
	// The person's answer to a judgement: every passage of it counts except those they reject. A later verdict on the
	// same judgement replaces the earlier one, as if it had been given then.
	| { kind: "verdict"; at: string; judgement: string; rejects: Ref[] }
	// A source from outside the folder that the guide added: the search query it came from, which search service
	// returned it, its reading copy and its source id.
	| { kind: "fetched"; at: string; url: string; view: string; query: string; provider?: string; source?: string }
	// A task that ended in an error instead of a result. provider: the provider returned the error (no credit, a
	// usage limit, a failed request) rather than the program or the model's answer failing.
	| ({ kind: "failed"; at: string; task: "map" | "judge" | "transcribe"; error: string; provider: boolean } & Spent);

/** An event before it is given its time. */
export type NewEvent<E = LedgerEvent> = E extends unknown ? Omit<E, "at"> : never;
type Query = Extract<LedgerEvent, { kind: "query" }>;

/** How each state is told to the guide, in this order. */
const STATE_LINES: [PassageState, string][] = [
	["understood", "understood (shown in a note whose judgement they accepted)"],
	["walked", "walked through, not yet shown in their own words"],
	["restated", "covered by a passage stating the same that they understood or walked through"],
	["faded", "understood before, now faded"],
	["contradicted", "contradicted by a note whose judgement they accepted, not reread since"],
];

/** A query's text as compared with earlier ones: case and spacing do not make a different query. */
export const normalizeQuery = (text: string) => text.trim().replace(/\s+/g, " ").toLowerCase();

/** Every ref an event points at. */
export function refsOf(event: NewEvent): Ref[] {
	if (event.kind === "mapped") {
		return [...event.paths, ...event.needs.flatMap((n) => [n.passage, n.needs]), ...(event.restates ?? []).flatMap((r) => [r.passage, r.same])];
	}
	if (event.kind === "offered") return event.paths;
	if (event.kind === "read") return [event.path];
	if (event.kind === "judged") return [...event.supports, ...event.opposes, ...event.missing];
	if (event.kind === "note") return event.about ? [event.about] : [];
	return [];
}

/** The record cannot be read: another version of omo wrote it, or a line in it is broken. The app offers to set it aside. */
export class RecordError extends Error {}

export class Ledger {
	readonly file: string;
	/** In time order, whatever order they were written in. */
	readonly events: LedgerEvent[] = [];
	onAdd: ((event: LedgerEvent) => void) | undefined;
	/** Units and source versions already written, so each is written once. */
	private units = new Set<string>();
	private sourceVersions = new Set<string>();
	/** The open folder's key in the store; queries and the current query are per folder. */
	readonly folder: string | undefined;

	constructor(data: string, folder?: string) {
		this.folder = folder;
		mkdirSync(data, { recursive: true, mode: 0o700 });
		this.file = join(data, "ledger.jsonl");
		if (existsSync(this.file) && statSync(this.file).size > 0) this.load(readFileSync(this.file));
		// Empty, or only a first line cut off mid-append and dropped: a new record.
		if (this.events.length === 0) this.write([{ kind: "ledger", at: new Date().toISOString(), v: LEDGER_VERSION, norm: NORM }]);
		const header = this.events[0];
		if (header?.kind !== "ledger" || header.v !== LEDGER_VERSION) {
			const v = header?.kind === "ledger" ? header.v : undefined;
			throw new RecordError(`Your record is in ${v === undefined ? "an older format" : `format ${v}`}; this omo reads format ${LEDGER_VERSION}.`);
		}
	}

	/**
	 * Every event is written as one line ending in a newline, so a file that does not end in one was cut off
	 * mid-append. That torn last line is dropped from the file; any other line that does not parse is corruption.
	 */
	private load(bytes: Buffer): void {
		const lines = bytes.toString("utf8").split("\n");
		const torn = bytes.length > 0 && bytes[bytes.length - 1] !== 0x0a;
		for (const [index, line] of lines.entries()) {
			if (!line.trim()) continue;
			try {
				this.remember(JSON.parse(line) as LedgerEvent);
			} catch (error) {
				if (torn && index === lines.length - 1) {
					truncateSync(this.file, bytes.lastIndexOf(0x0a) + 1);
					return;
				}
				throw new RecordError(`Line ${index + 1} of your record is broken: ${error instanceof Error ? error.message : String(error)}.`);
			}
		}
		// A complete last record without its newline: add it, so the next append starts on its own line.
		if (torn) appendFileSync(this.file, "\n");
	}

	private remember(event: LedgerEvent): void {
		this.events.push(event);
		if (event.kind === "unit") this.units.add(event.id);
		if (event.kind === "source") this.sourceVersions.add(`${event.id} ${event.fingerprint}`);
	}

	/** One append for all of them, so another omo writing to the same record cannot come between them. */
	private write(events: LedgerEvent[]): void {
		appendFileSync(this.file, events.map((e) => `${JSON.stringify(e)}\n`).join(""), { mode: 0o600 });
		for (const event of events) this.remember(event);
	}

	add(event: NewEvent): void {
		const full = { ...event, at: new Date().toISOString() } as LedgerEvent;
		this.write([full]);
		this.onAdd?.(full);
	}

	/** Every source the record knows, for finding a folder's files again. */
	sources(): SourceRecord[] {
		return this.events.flatMap((e) => (e.kind === "source" ? [{ id: e.id, fingerprint: e.fingerprint, place: e.place }] : []));
	}

	/** The recorded text of every unit pointed at, for finding edited units again. */
	quotes(): Extract<LedgerEvent, { kind: "unit" }>[] {
		return this.events.filter((e) => e.kind === "unit");
	}

	/**
	 * Write the text of each unit these refs point at, and its source, the first time either is pointed at, so
	 * the record can find them after the sources change. Opening a folder writes nothing; pointing does.
	 */
	noteUnits(catalog: Catalog, refs: Iterable<Ref>): void {
		for (const unit of new Set([...refs].flat())) {
			const source = catalog.source(sourceOfUnit(unit));
			if (source?.fingerprint && source.place && source.name && !this.sourceVersions.has(`${source.id} ${source.fingerprint}`)) {
				this.add({ kind: "source", id: source.id, fingerprint: source.fingerprint, place: source.place, name: source.name });
			}
			if (this.units.has(unit)) continue;
			const quote = catalog.quote(unit);
			if (quote) this.add({ kind: "unit", id: unit, ...quote });
		}
	}

	/**
	 * Record a query in the open folder, which makes it the current one. Text typed before in this folder, the same
	 * up to case and spacing, keeps its id. Returns the id, which what follows under it refers to.
	 */
	recordQuery(text: string, parent?: string): string {
		const known = this.queryNamed(text);
		const id = known?.id ?? randomUUID();
		const under = known ? known.parent : parent;
		this.add({ kind: "query", id, text, ...(this.folder && { folder: this.folder }), ...(under && { parent: under }) });
		return id;
	}

	/** The query of the open folder typed as this text before, up to case and spacing. */
	queryNamed(text: string): Query | undefined {
		const same = normalizeQuery(text);
		return this.events.findLast((e): e is Query => e.kind === "query" && e.folder === this.folder && normalizeQuery(e.text) === same);
	}

	/** A query of the open folder by its id, as it was last recorded. */
	query(id: string | undefined): Query | undefined {
		return id === undefined ? undefined : this.events.findLast((e): e is Query => e.kind === "query" && e.id === id && e.folder === this.folder);
	}

	/** The way to a query: the query it is a detour of, and so on up to the one it began from, then the query itself. */
	trail(id: string | undefined): Query[] {
		const trail: Query[] = [];
		for (let q = this.query(id); q && !trail.includes(q); q = this.query(q.parent)) trail.unshift(q);
		return trail;
	}

	recordRead(ref: Ref): void {
		this.add({ kind: "read", path: ref, query: this.currentQuery()?.id });
	}

	/** Record the person's own words. Returns the note's id, which a judgement refers to. */
	recordNote(text: string, from?: { id: string; text: string }, about?: Ref): string {
		const id = randomUUID();
		this.add({ kind: "note", id, text, query: this.currentQuery()?.id, ...(from && { from: from.id, edited: from.text !== text }), ...(about && { about }) });
		return id;
	}

	/** The person's latest answer to a judgement, if they gave one. */
	verdictOf(judgement: string): Extract<LedgerEvent, { kind: "verdict" }> | undefined {
		return this.events.findLast((e): e is Extract<LedgerEvent, { kind: "verdict" }> => e.kind === "verdict" && e.judgement === judgement);
	}

	/** The latest query in the open folder. The record spans every folder, so the record's latest may be elsewhere. */
	currentQuery(): Query | undefined {
		return this.events.findLast((e): e is Query => e.kind === "query" && e.folder === this.folder);
	}

	/** The latest map under a query. */
	mapOf(query: string | undefined): Extract<LedgerEvent, { kind: "mapped" }> | undefined {
		return query ? this.events.findLast((e): e is Extract<LedgerEvent, { kind: "mapped" }> => e.kind === "mapped" && e.query === query) : undefined;
	}

	/** The paths the latest map under a query proposed. */
	pathsOf(query: string | undefined): Ref[] {
		return this.mapOf(query)?.paths ?? [];
	}

	/**
	 * The open folder's history, one entry per query: what was read, noted and judged under it. Queries come in the
	 * order of their last activity, so one taken up again moves to the end; at is that last activity's time.
	 */
	history(): Visit[] {
		const visits = new Map<string, Visit>();
		for (const e of this.events) {
			let visit: Visit | undefined;
			if (e.kind === "query" && e.folder === this.folder) {
				visit = visits.get(e.id) ?? { query: e, at: e.at, entries: [] };
				visit.query = e;
			} else if ((e.kind === "read" || e.kind === "note" || e.kind === "judged") && e.query) {
				visit = visits.get(e.query);
				visit?.entries.push(e);
			}
			if (!visit) continue;
			visit.at = e.at;
			visits.delete(visit.query.id);
			visits.set(visit.query.id, visit);
		}
		return [...visits.values()];
	}

	/**
	 * What the hidden guide is told about the person: pointers and their own words, never model text. Only the last
	 * FOR_GUIDE_ENTRIES queries, notes and judgements are given, in time order. Pointers are shown where they are now
	 * in the open folder; one in a source outside it is named by where that source came from. Given the understanding
	 * graph, it then says where the person stands with every passage of this folder they have been through, and
	 * quotes the start of each passage they understand outside it.
	 */
	forGuide(catalog: Catalog, understanding?: Understanding, now = new Date()): string {
		const lines: string[] = [];
		const places = new Map(this.sources().map((s) => [s.id, s.place]));
		const quoted = new Map(this.quotes().map((q) => [q.id, q.exact]));
		const placeOf = (ref: Ref) => places.get(sourceOfUnit(ref[0])) ?? "a source no longer recorded";
		const here = (refs: Ref[]) => [
			...new Set(
				refs.map((ref) => {
					const loc = catalog.locate(ref);
					return loc ? locatorId(loc) : `a passage of ${placeOf(ref)}, outside this folder`;
				}),
			),
		];
		const entries = this.events.filter((e) => e.kind === "query" || e.kind === "note" || e.kind === "judged");
		const from = entries.length > FOR_GUIDE_ENTRIES ? this.events.indexOf(entries.at(-FOR_GUIDE_ENTRIES)!) : 0;
		for (const e of this.events.slice(from)) {
			if (e.kind === "query") {
				const from = this.query(e.parent);
				lines.push(`searched for: ${e.text}${from ? `, a detour on their way to: ${from.text}` : ""}`);
			}
			// With the understanding, reads are told as where the person stands below, so they are not listed here.
			if (e.kind === "read" && !understanding) {
				const loc = catalog.locate(e.path);
				if (loc) lines.push(`read: ${locatorId(loc)}`);
			}
			if (e.kind === "note") {
				const on = e.about && here([e.about])[0];
				lines.push(`wrote in their own words${on ? `, on ${on}` : ""}: ${e.text}`);
			}
			if (e.kind === "judged") {
				const [supports, opposes, missing] = [e.supports, e.opposes, e.missing].map((refs) => here(refs));
				const list = (ids: string[]) => (ids.length ? ids.join(", ") : "none");
				const verdict = this.verdictOf(e.id);
				const rejected = verdict ? here(verdict.rejects) : [];
				const answer = !verdict ? "they have not answered it" : rejected.length ? `they reject ${rejected.join(", ")} and accept the rest` : "they accept all of it";
				lines.push(`that note, as you judged it: supported by ${list(supports)}; contradicts ${list(opposes)}; leaves out ${list(missing)}; ${answer}`);
			}
		}
		if (understanding) {
			const by = new Map<PassageState, string[]>();
			const elsewhere: string[] = [];
			for (const ref of understanding.passages()) {
				const loc = catalog.locate(ref);
				if (!loc) {
					if (understanding.understands(ref, now)) {
						const text = ref.map((unit) => quoted.get(unit) ?? "").join(" ").replace(/\s+/g, " ").trim();
						elsewhere.push(`${placeOf(ref)}: "${text.length > ELSEWHERE_QUOTE ? `${text.slice(0, ELSEWHERE_QUOTE)}..."` : `${text}"`}`);
					}
					continue;
				}
				const state = understanding.state(ref, now);
				if (state !== "new") by.set(state, [...(by.get(state) ?? []), locatorId(loc)]);
			}
			for (const [state, label] of STATE_LINES) {
				const ids = by.get(state);
				if (ids?.length) lines.push(`${label}: ${ids.join(", ")}`);
			}
			if (elsewhere.length) lines.push(`understood in sources outside this folder, which your tools cannot open (the start of each passage):\n${elsewhere.map((l) => `  ${l}`).join("\n")}`);
		}
		return lines.length ? lines.join("\n") : "(nothing yet)";
	}
}
