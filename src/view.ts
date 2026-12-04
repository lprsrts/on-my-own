// How the room, the record and the guide's answers are put in front of the person. Only frontends import this.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Understanding } from "./graph.ts";
import type { Ledger, Visit } from "./ledger.ts";
import { PhotonImage, resize, SamplingFilter } from "@silvia-odwyer/photon-node";
import { mediaType } from "./media.ts";
import { renderLines } from "./pdf.ts";
import type { Origin, Room } from "./room.ts";
import { lineSpan, type Passage } from "./sources.ts";
import { Lexer, type Token } from "marked";
import { hyperlink } from "@earendil-works/pi-tui";
import { type Ref, refKey } from "./units.ts";

export { firstLine } from "./sources.ts";
export { textFragmentLink } from "./web.ts";

/** A passage with the ref the record knows it by. */
type Shown = Passage & { ref: Ref };

/** Where the passage comes from. */
export function origin(room: Room, p: Passage): Origin {
	return room.describe(p.file);
}

/** Where the passage comes from, for the person: a file and lines, a PDF page, or a web address. */
export function label(room: Room, p: Passage): string {
	const o = room.describe(p.file);
	return o.kind === "text" ? `${o.label}:${lineSpan(p.startLine, p.endLine)}` : o.label;
}

/** One place in a source, for lists that group places by source: a page of a PDF, or lines of a text. */
export interface Place {
	source: string;
	page?: number;
	lines?: { from: number; span: string };
}

const placeOfOrigin = (o: Origin, lines?: Place["lines"]): Place =>
	o.kind === "pdf" ? { source: o.label.slice(0, -` · page ${o.page}`.length), page: o.page } : o.kind === "text" ? { source: o.label, lines } : { source: o.label };

/** Where a passage is, as a place. */
export const placeOf = (room: Room, p: Passage): Place => placeOfOrigin(room.describe(p.file), { from: p.startLine, span: lineSpan(p.startLine, p.endLine) });

/** Where a read tool call looked, from its "path:from-to" (or path alone), as a place. */
export function placeOfRead(room: Room, where: string): Place {
	const at = /^(.*):((\d+)(?:-\d*)?)$/.exec(where);
	const file = (at ? at[1] : where).replace(/^@/, "");
	return placeOfOrigin(room.describe(file), at ? { from: Number(at[3]), span: at[2] } : undefined);
}

/** Numbers as runs: 19, 20, 21, 23 as "19-21, 23". */
function runs(numbers: number[]): string {
	const out: string[] = [];
	for (let i = 0; i < numbers.length; ) {
		let j = i;
		while (j + 1 < numbers.length && numbers[j + 1] === numbers[j] + 1) j++;
		out.push(lineSpan(numbers[i], numbers[j]));
		i = j + 1;
	}
	return out.join(", ");
}

/** Places grouped by source, in the order each source first comes: "thesis.pdf · pages 19-21, 23", "ohm.md:3, 9-12". */
export function groupPlaces(places: Place[]): string[] {
	const bySource = new Map<string, Place[]>();
	for (const p of places) bySource.set(p.source, [...(bySource.get(p.source) ?? []), p]);
	return [...bySource].map(([source, ps]) => {
		const pages = [...new Set(ps.flatMap((p) => p.page ?? []))].sort((a, b) => a - b);
		if (pages.length) return `${source} · ${pages.length === 1 ? "page" : "pages"} ${runs(pages)}`;
		const spans = new Map(ps.flatMap((p) => (p.lines ? [[p.lines.span, p.lines.from] as const] : [])));
		const sorted = [...spans].sort((a, b) => a[1] - b[1]).map(([span]) => span);
		return sorted.length ? `${source}:${sorted.join(", ")}` : source;
	});
}

/** Whether a source is Markdown, whose emphasis is drawn rather than shown as marks. */
export const isMarkdown = (file: string): boolean => /\.(md|markdown)$/i.test(file);

export interface InlineStyle {
	bold(text: string): string;
	italic(text: string): string;
	code(text: string): string;
}

/** No styling: the marks taken out and the words left, for a line of plain text. */
export const PLAIN: InlineStyle = { bold: (t) => t, italic: (t) => t, code: (t) => t };

/**
 * One line of Markdown with its emphasis, code and links drawn in the style given instead of shown as marks, as
 * marked reads it. The words stay as written; a link shows its words, linked.
 */
export function inlineMarkdown(line: string, style: InlineStyle): string {
	const draw = (tokens: Token[]): string =>
		tokens
			.map((t) => {
				if (t.type === "strong") return style.bold(draw(t.tokens ?? []));
				if (t.type === "em") return style.italic(draw(t.tokens ?? []));
				if (t.type === "codespan") return style.code(t.text);
				if (t.type === "link") return style === PLAIN ? draw(t.tokens ?? []) : hyperlink(draw(t.tokens ?? []), t.href);
				if (t.type === "escape" || t.type === "text") return "tokens" in t && t.tokens?.length ? draw(t.tokens) : t.text;
				return t.raw;
			})
			.join("");
	return draw(Lexer.lexInline(line));
}

/**
 * A one-character mark before a path: ↻ understood before, now faded. What a note was judged to do is not marked:
 * it only changes which paths come first.
 */
export function mark(understanding: Understanding, p: { ref: Ref }): string {
	return understanding.state(p.ref) === "faded" ? "↻" : " ";
}

/** Longest side an image source is drawn at in the terminal. */
const SHOWN_SIDE = 1600;

/** An image source as a PNG the terminal can draw, at most SHOWN_SIDE on its longest side; undefined if it cannot be read. */
export function viewableImage(file: string): Uint8Array | undefined {
	const type = mediaType(file);
	if (type !== "image/png" && type !== "image/jpeg" && type !== "image/webp") return undefined;
	try {
		const image = PhotonImage.new_from_byteslice(readFileSync(file));
		try {
			const [w, h] = [image.get_width(), image.get_height()];
			const scale = Math.min(1, SHOWN_SIDE / Math.max(w, h));
			if (scale === 1) return type === "image/png" ? readFileSync(file) : image.get_bytes();
			const small = resize(image, Math.max(1, Math.round(w * scale)), Math.max(1, Math.round(h * scale)), SamplingFilter.Lanczos3);
			try {
				return small.get_bytes();
			} finally {
				small.free();
			}
		} finally {
			image.free();
		}
	} catch {
		return undefined;
	}
}

/**
 * The page region of a PDF passage as a PNG, kept in the folder's part of the store, with its path. A region drawn
 * before is read back: its name comes from the passage's unit ids, which change with its text, and its lines.
 */
export function pageImage(room: Room, p: Shown, o: Extract<Origin, { kind: "pdf" }>): { png: Uint8Array; file: string } {
	const file = renderFile(room, p);
	if (existsSync(file)) return { png: readFileSync(file), file };
	const png = renderLines(readFileSync(o.file), o.page, p.startLine, p.endLine);
	mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
	writeFileSync(file, png, { mode: 0o600 });
	return { png, file };
}

/** Whether a PDF passage's page region was drawn before, so showing it again costs no drawing. */
export const pageDrawn = (room: Room, p: Shown): boolean => existsSync(renderFile(room, p));

const renderFile = (room: Room, p: Shown) =>
	join(room.stateDir, "renders", `${createHash("sha256").update(`${refKey(p.ref)} ${p.startLine}-${p.endLine}`).digest("hex").slice(0, 16)}.png`);

/** The record's counts in one line. */
export function recordLine(ledger: Ledger, understanding: Understanding): string {
	const c = understanding.counts(undefined, ledger.currentQuery()?.id);
	const n = (count: number, one: string) => `${count} ${one}${count === 1 ? "" : "s"}`;
	return [
		`${n(c.passages, "passage")}: ${c.understood} understood, ${c.walked} read, ${c.faded} faded, ${c.contradicted} contradicted`,
		`${n(c.claims, "note")}, ${c.judged} accepted`,
	].join(" · ");
}

/**
 * The folder's queries as a tree, flattened for a list: each query, then the detours typed on the way to it, deeper by
 * one. Latest activity first at every level, a query's detours counting as its activity.
 */
export function queryTree(visits: Visit[]): { visit: Visit; depth: number }[] {
	const ids = new Set(visits.map((v) => v.query.id));
	const children = new Map<string | undefined, Visit[]>();
	for (const v of visits) {
		const parent = v.query.parent && ids.has(v.query.parent) ? v.query.parent : undefined;
		children.set(parent, [...(children.get(parent) ?? []), v]);
	}
	// History is in order of last activity, so a later place is later activity, even within one millisecond.
	const order = new Map(visits.map((v, i) => [v.query.id, i]));
	const latest = new Map<string, number>();
	const last = (v: Visit): number => {
		const known = latest.get(v.query.id);
		if (known !== undefined) return known;
		const own = order.get(v.query.id)!;
		latest.set(v.query.id, own);
		const at = Math.max(own, ...(children.get(v.query.id) ?? []).map(last));
		latest.set(v.query.id, at);
		return at;
	};
	const out: { visit: Visit; depth: number }[] = [];
	const walk = (parent: string | undefined, depth: number) => {
		for (const v of [...(children.get(parent) ?? [])].sort((a, b) => last(b) - last(a))) {
			out.push({ visit: v, depth });
			walk(v.query.id, depth + 1);
		}
	};
	walk(undefined, 0);
	return out;
}
