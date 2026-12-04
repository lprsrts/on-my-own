// The only place text shown to the person comes from: bytes read from their own sources.
import { readFileSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import approxSearch from "approx-string-match";

export interface Locator {
	file: string;
	startLine: number;
	endLine: number;
}

export interface Passage extends Locator {
	absPath: string;
	text: string;
}

export const MAX_PASSAGE_LINES = 40;

export class LocatorError extends Error {}

/** Lines as the person reads them: one line as itself, more as a range. */
export const lineSpan = (start: number, end: number): string => (start === end ? `${start}` : `${start}-${end}`);

export function locatorId(loc: Locator): string {
	return `${loc.file}:${loc.startLine}-${loc.endLine}`;
}

/** Turn a pointer into the verbatim lines it points at, or throw if it does not point at real source text. */
export function resolvePassage(root: string, loc: Locator): Passage {
	const rootReal = realpathSync(root);
	const requested = loc.file.replace(/^@/, "");
	let absPath: string;
	try {
		absPath = realpathSync(isAbsolute(requested) ? requested : resolve(rootReal, requested));
	} catch {
		throw new LocatorError(`${loc.file}: no such file`);
	}
	const rel = relative(rootReal, absPath);
	if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
		throw new LocatorError(`${loc.file}: outside the sources folder`);
	}

	const bytes = readFileSync(absPath);
	if (bytes.includes(0)) throw new LocatorError(`${loc.file}: not a text file`);
	// A lone CR ends a line too, as units.ts and marked count lines.
	const lines = bytes.toString("utf8").split(/\r\n?|\n/);
	if (lines.at(-1) === "") lines.pop();

	const { startLine, endLine } = loc;
	if (!Number.isInteger(startLine) || !Number.isInteger(endLine) || startLine < 1 || endLine < startLine) {
		throw new LocatorError(`${loc.file}: bad line range ${startLine}-${endLine}`);
	}
	if (endLine > lines.length) {
		throw new LocatorError(`${loc.file}: has ${lines.length} lines, range ${startLine}-${endLine} runs past the end`);
	}
	if (endLine - startLine + 1 > MAX_PASSAGE_LINES) {
		throw new LocatorError(`${loc.file}: range ${startLine}-${endLine} is longer than ${MAX_PASSAGE_LINES} lines`);
	}
	const text = lines.slice(startLine - 1, endLine).join("\n");
	if (text.trim() === "") throw new LocatorError(`${loc.file}: range ${startLine}-${endLine} is blank`);

	return { file: rel.split(sep).join("/"), startLine, endLine, absPath, text };
}

/** The passage's first line that is not blank, for a short label. */
export function firstLine(p: Passage): string {
	return p.text.split("\n").find((l) => l.trim() !== "")?.trim() ?? "";
}

/** resolvePassage, returning the refusal instead of throwing it. Other errors still throw. */
export function tryResolvePassage(root: string, loc: Locator): Passage | LocatorError {
	try {
		return resolvePassage(root, loc);
	} catch (error) {
		if (error instanceof LocatorError) return error;
		throw error;
	}
}

/** The passage's own text with a little of what surrounds it, so it can be found again after the file changes. */
export interface Anchor {
	exact: string;
	prefix: string;
	suffix: string;
}

const CONTEXT = 32;

function viewText(root: string, file: string): string | undefined {
	try {
		const lines = readFileSync(resolve(root, file), "utf8").split(/\r\n?|\n/);
		if (lines.at(-1) === "") lines.pop();
		return lines.join("\n");
	} catch {
		return undefined;
	}
}

function offsetOfLine(text: string, line: number): number {
	let offset = 0;
	for (let i = 1; i < line; i++) offset = text.indexOf("\n", offset) + 1;
	return offset;
}

export function anchorOf(root: string, passage: Passage): Anchor {
	const text = viewText(root, passage.file) ?? passage.text;
	const start = offsetOfLine(text, passage.startLine);
	const end = start + passage.text.length;
	return {
		exact: passage.text,
		prefix: text.slice(Math.max(0, start - CONTEXT), start),
		suffix: text.slice(end, end + CONTEXT),
	};
}

/**
 * Find where an anchored passage now sits in its file. Tolerates small edits to the passage itself. Also gives the
 * match's errors and how much of the surrounding text agrees (0-2), to compare matches in different files.
 */
export function relocate(root: string, file: string, anchor: Anchor): (Locator & { errors: number; context: number }) | undefined {
	const text = viewText(root, file);
	if (text === undefined) return undefined;

	const matches: Array<{ start: number; end: number; errors: number }> = [];
	for (let at = text.indexOf(anchor.exact); at !== -1; at = text.indexOf(anchor.exact, at + 1)) {
		matches.push({ start: at, end: at + anchor.exact.length, errors: 0 });
	}
	if (matches.length === 0) {
		matches.push(...approxSearch(text, anchor.exact, Math.min(40, Math.floor(anchor.exact.length * 0.15))));
	}
	if (matches.length === 0) return undefined;

	const context = (m: { start: number; end: number }) =>
		(text.slice(Math.max(0, m.start - anchor.prefix.length), m.start) === anchor.prefix ? 1 : 0) +
		(text.slice(m.end, m.end + anchor.suffix.length) === anchor.suffix ? 1 : 0);
	matches.sort((a, b) => a.errors - b.errors || context(b) - context(a));
	const best = matches[0];

	const lineAt = (offset: number) => text.slice(0, offset).split("\n").length;
	const startLine = lineAt(best.start);
	const endLine = lineAt(Math.max(best.start, best.end - 1));
	if (endLine - startLine + 1 > MAX_PASSAGE_LINES) return undefined;
	return { file, startLine, endLine, errors: best.errors, context: context(best) };
}
