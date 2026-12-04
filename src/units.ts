// Units: the smallest pieces of a reading copy a pointer can stand for (a paragraph, a list item, a code or formula
// block, a PDF text block), and the catalog that widens a pointer to whole units and finds units again later.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { marked, type Token } from "marked";
import { type Anchor, anchorOf, type Locator, LocatorError, MAX_PASSAGE_LINES, type Passage, relocate, tryResolvePassage } from "./sources.ts";

export interface Unit {
	/** First and last line, 1-based and inclusive. */
	start: number;
	end: number;
	/** sha256 hex of the normalized text. */
	norm: string;
	id?: string;
}

export const MAX_UNIT_LINES = 20;
/** The normalization below, frozen: changing it changes every unit id, so a change gets a new number. */
export const NORM = 1;
/** List items this short are grouped, so a list of one-line items is not many tiny steps. */
const SHORT_ITEM_LINES = 2;
const ITEM_GROUP_LINES = 6;
/** Shorter old text is not moved onto new text: "Proof." matches too much. */
const MIN_ALIAS_CHARS = 20;

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

function normalize(text: string): string {
	return text.normalize("NFKC").replaceAll("­", "").replace(/\s+/g, " ").trim();
}

/** A source's text fingerprint: re-saving a file, or a PDF with new metadata, keeps it. */
export function fingerprint(texts: readonly string[]): string {
	return sha256(texts.map(normalize).join("\f"));
}

const viewMode = (view: string): "markdown" | "blocks" => (/\.(md|markdown)$/i.test(view) ? "markdown" : "blocks");

type Span = [start: number, end: number];

export function segment(text: string, mode: "markdown" | "blocks"): Omit<Unit, "id">[] {
	// Split as marked and sources.ts split, so a lone CR ends a line for all three.
	const lines = text.split(/\r\n?|\n/);
	const spans = mode === "markdown" ? markdownSpans(text.replace(/\r\n?/g, "\n")) : blockSpans(lines);
	return spans.flatMap(([start, end]) => capped(lines, start, end)).map(([start, end]) => ({
		start,
		end,
		norm: sha256(normalize(lines.slice(start - 1, end).join("\n"))),
	}));
}

/** The non-blank lines of a piece of raw text that starts on line `line`. */
function trimmed(raw: string, line: number): Span | undefined {
	const rows = raw.split("\n");
	const first = rows.findIndex((r) => r.trim() !== "");
	if (first === -1) return undefined;
	const last = rows.findLastIndex((r) => r.trim() !== "");
	return [line + first, line + last];
}

const newlines = (raw: string) => raw.split("\n").length - 1;

function markdownSpans(text: string): Span[] {
	const spans: Span[] = [];
	let line = 1;
	// A formula opened by $$ whose closing $$ is in a later token, after a blank line.
	let math: Span | undefined;
	for (const token of marked.lexer(text) as Token[]) {
		const span = trimmed(token.raw, line);
		const odd = (token.raw.split("$$").length - 1) % 2 === 1;
		if (math && span) {
			math[1] = span[1];
			if (odd) {
				spans.push(math);
				math = undefined;
			}
		} else if (token.type === "list" && span) spans.push(...listSpans(token.items, line));
		else if (span && token.type === "paragraph" && token.raw.trim().startsWith("$$") && odd) math = span;
		else if (span) spans.push(span);
		line += newlines(token.raw);
	}
	if (math) spans.push(math);
	return spans;
}

function listSpans(items: { raw: string }[], line: number): Span[] {
	const spans: Span[] = [];
	let group: Span | undefined;
	for (const item of items) {
		const span = trimmed(item.raw, line);
		line += newlines(item.raw);
		if (!span) continue;
		const short = span[1] - span[0] + 1 <= SHORT_ITEM_LINES;
		if (short && group && span[1] - group[0] + 1 <= ITEM_GROUP_LINES) group[1] = span[1];
		else {
			if (group) spans.push(group);
			group = short ? span : undefined;
			if (!short) spans.push(span);
		}
	}
	if (group) spans.push(group);
	return spans;
}

const FENCE = /^\s*(```|~~~)/;

function blockSpans(lines: string[]): Span[] {
	const spans: Span[] = [];
	let open: Span | undefined;
	let fence: string | undefined;
	lines.forEach((text, i) => {
		const n = i + 1;
		if (fence) {
			open![1] = n;
			if (text.trim().startsWith(fence)) fence = undefined;
			return;
		}
		const opens = FENCE.exec(text)?.[1];
		if (text.trim() === "") open = undefined;
		else if (open) open[1] = n;
		else spans.push((open = [n, n]));
		if (opens) fence = opens;
	});
	return spans;
}

/**
 * Whether a pointer from line s to e stands for a block: it covers at least half of the block, or the block makes
 * up at least half of it. Snapping widens pointers by this rule.
 */
export function mostlyCovers(block: { start: number; end: number }, s: number, e: number): boolean {
	const overlap = Math.min(block.end, e) - Math.max(block.start, s) + 1;
	return overlap > 0 && (overlap * 2 >= block.end - block.start + 1 || overlap * 2 >= e - s + 1);
}

/** A unit longer than MAX_UNIT_LINES, cut into chunks that end at the end of a sentence where one is in reach. */
function capped(lines: string[], start: number, end: number): Span[] {
	const chunks: Span[] = [];
	while (end - start + 1 > MAX_UNIT_LINES) {
		let cut = start + MAX_UNIT_LINES - 1;
		for (let n = cut; n > start; n--) {
			if (/[.:!?]$/.test(lines[n - 1].trim())) {
				cut = n;
				break;
			}
		}
		chunks.push([start, cut]);
		start = cut + 1;
	}
	chunks.push([start, end]);
	return chunks;
}

/** Unit ids that are contiguous and in source order: what the record and the graph point at. */
export type Ref = readonly string[];
export const refKey = (ref: Ref): string => ref.join("+");
/** The items in order, without a later one whose ref was seen before. */
export function uniqueRefs<T = Ref>(items: Iterable<T>, ref: (item: T) => Ref = (item) => item as Ref): T[] {
	const seen = new Set<string>();
	return [...items].filter((item) => !seen.has(refKey(ref(item))) && Boolean(seen.add(refKey(ref(item)))));
}

/**
 * One source and its reading copies, in order (a PDF's pages). The room also gives the source's fingerprint, where
 * it is (a real path or an address) and its path in the folder, for the person's record.
 */
export interface SourceViews {
	id: string;
	views: string[];
	fingerprint?: string;
	place?: string;
	name?: string;
}

/** A source's unit ids: `<source>:<first 12 hex of norm>`, with `.n` for the n-th repeat of the same text. */
function withIds(source: string, views: Omit<Unit, "id">[][]): Unit[][] {
	const seen = new Map<string, number>();
	return views.map((units) =>
		units.map((u) => {
			const n = seen.get(u.norm) ?? 0;
			seen.set(u.norm, n + 1);
			return { ...u, id: `${source}:${u.norm.slice(0, 12)}${n ? `.${n}` : ""}` };
		}),
	);
}

export const sourceOfUnit = (unit: string): string => unit.slice(0, unit.indexOf(":"));

/**
 * The units of the reading room, segmented on first use and kept in memory. `sources` lists the room's sources
 * and is asked again when a view is not known yet, so a page added during a turn is found. A file in the room
 * that no source lists is a source of its own.
 */
export class Catalog {
	readonly dir: string;
	private readonly sources: () => SourceViews[];
	private readonly viewSource = new Map<string, string>();
	private readonly records = new Map<string, SourceViews>();
	private readonly units = new Map<string, Unit[]>();
	private readonly where = new Map<string, { view: string; index: number }>();
	/** Old unit ids and the units that hold their text now. */
	private readonly renamed = new Map<string, string>();
	/** Sources looked for and not in this folder, so looking again does not list the room each time. */
	private readonly absent = new Set<string>();

	constructor(dir: string, sources: () => SourceViews[] = () => []) {
		this.dir = dir;
		this.sources = sources;
	}

	/** The same text in two places is one source: the first place found describes it, and it has the views of all. */
	private refresh(): void {
		const found = new Map<string, SourceViews>();
		for (const source of this.sources()) {
			const first = found.get(source.id);
			found.set(source.id, first ? { ...first, views: [...first.views, ...source.views] } : source);
			for (const view of source.views) this.viewSource.set(view, source.id);
		}
		for (const [id, source] of found) {
			this.records.set(id, source);
			this.absent.delete(id);
		}
	}

	private read(view: string): string | undefined {
		try {
			return readFileSync(join(this.dir, view), "utf8");
		} catch {
			return undefined;
		}
	}

	sourceOfView(view: string): string | undefined {
		if (!this.viewSource.has(view)) this.refresh();
		if (!this.viewSource.has(view)) {
			const text = this.read(view);
			if (text === undefined) return undefined;
			const print = fingerprint([text]);
			const id = `s_${print.slice(0, 16)}`;
			this.viewSource.set(view, id);
			this.records.set(id, { id, views: [view], fingerprint: print, place: join(this.dir, view), name: view });
		}
		return this.viewSource.get(view);
	}

	viewsOf(source: string): string[] {
		if (!this.records.has(source) && !this.absent.has(source)) {
			this.refresh();
			if (!this.records.has(source)) this.absent.add(source);
		}
		return this.records.get(source)?.views ?? [];
	}

	/** What the room says about a source in this folder. */
	source(id: string): SourceViews | undefined {
		this.viewsOf(id);
		return this.records.get(id);
	}

	/** The units of a view, with ids. Segments the view's whole source, since repeat numbers run across it. */
	unitsOf(view: string): Unit[] {
		const source = this.sourceOfView(view);
		if (source && !this.units.has(view)) {
			const views = this.viewsOf(source);
			const texts = views.map((v) => this.read(v) ?? "");
			withIds(source, texts.map((t, i) => segment(t, viewMode(views[i])))).forEach((units, i) => {
				this.units.set(views[i], units);
				units.forEach((u, index) => this.where.set(u.id!, { view: views[i], index }));
			});
		}
		return this.units.get(view) ?? [];
	}

	private find(unit: string): { view: string; index: number } | undefined {
		if (!this.where.has(unit)) this.viewsOf(sourceOfUnit(unit)).forEach((v) => this.unitsOf(v));
		return this.where.get(unit);
	}

	/** A unit's text with a little of what surrounds it (a W3C TextQuoteSelector), so it can be found after edits. */
	quote(unit: string): Anchor | undefined {
		const passage = this.passage([unit]);
		return passage && anchorOf(this.dir, passage);
	}

	/** A ref's text where it is now in this folder; undefined when it is not here. */
	passage(ref: Ref): Passage | undefined {
		const loc = this.locate(ref);
		const passage = loc && tryResolvePassage(this.dir, loc);
		return passage instanceof LocatorError ? undefined : passage;
	}

	/**
	 * Widen a pointer to the whole units it mostly covers: those it covers at least half of, or that make up at
	 * least half of it, else the one it overlaps most, with any gap filled.
	 */
	snap(loc: Locator): { ref: Ref; loc: Locator } | LocatorError {
		const passage = tryResolvePassage(this.dir, loc);
		if (passage instanceof LocatorError) return passage;
		const { file, startLine: s, endLine: e } = passage;
		const units = this.unitsOf(file);
		const overlap = (u: Unit) => Math.min(u.end, e) - Math.max(u.start, s) + 1;
		const hit = units.filter((u) => overlap(u) > 0);
		if (hit.length === 0) return new LocatorError(`${file}: lines ${s}-${e} are in no block of text`);
		let kept = hit.filter((u) => mostlyCovers(u, s, e));
		if (kept.length === 0) kept = [hit.reduce((a, b) => (overlap(b) > overlap(a) ? b : a))];
		const ref = units.slice(units.indexOf(kept[0]), units.indexOf(kept.at(-1)!) + 1);
		const start = ref[0].start;
		const end = ref.at(-1)!.end;
		if (end - start + 1 > MAX_PASSAGE_LINES) {
			const blocks = hit.map((u) => `${u.start}-${u.end}`).join(", ");
			return new LocatorError(
				`${file}: lines ${s}-${e} widen to whole blocks (lines ${blocks}), ${start}-${end}, longer than ${MAX_PASSAGE_LINES} lines; point at fewer blocks`,
			);
		}
		return { ref: ref.map((u) => u.id!), loc: { file, startLine: start, endLine: end } };
	}

	/**
	 * Where a ref's units are now, in the one view that holds most of them, following the aliases found at start.
	 * Undefined when none is in this folder.
	 */
	locate(ref: Ref): Locator | undefined {
		const found = ref.map((u) => this.find(this.renamed.get(u) ?? u)).filter((at) => at !== undefined);
		if (found.length === 0) return undefined;
		const count = (view: string) => found.filter((at) => at.view === view).length;
		const view = found.map((at) => at.view).reduce((a, b) => (count(b) > count(a) ? b : a));
		const indexes = found.filter((at) => at.view === view).map((at) => at.index);
		const units = this.units.get(view)!;
		const startLine = units[Math.min(...indexes)].start;
		const endLine = units[Math.max(...indexes)].end;
		if (endLine - startLine + 1 > MAX_PASSAGE_LINES) return undefined;
		return { file: view, startLine, endLine };
	}

	/**
	 * Old unit ids whose text was edited, mapped to the unit that now holds that text. Only for units of sources
	 * in this folder, only when the text is found inside exactly one unit, and only for text long enough not to
	 * match by chance. The best match over all the source's views wins (fewest errors, then the most surrounding
	 * text that agrees), so a similar page earlier in a PDF does not take it. Nothing is written: the map is
	 * rebuilt at every start, and kept here for locate.
	 */
	aliases(quotes: Iterable<{ id: string } & Anchor>): ReadonlyMap<string, string> {
		const alias = this.renamed;
		for (const quote of quotes) {
			if (quote.exact.length < MIN_ALIAS_CHARS || this.find(quote.id)) continue;
			const [best] = this.viewsOf(sourceOfUnit(quote.id))
				.flatMap((view) => relocate(this.dir, view, quote) ?? [])
				.sort((a, b) => a.errors - b.errors || b.context - a.context);
			const hit = best ? this.unitsOf(best.file).filter((u) => u.start <= best.endLine && u.end >= best.startLine) : [];
			if (hit.length === 1) alias.set(quote.id, hit[0].id!);
		}
		return alias;
	}
}
