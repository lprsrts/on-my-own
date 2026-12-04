// The guide's read-only file tools: read, grep, find and ls, confined to one folder. Pure Node: nothing is spawned,
// fetched or written.
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { existsSync, globSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, join, matchesGlob, relative, resolve, sep } from "node:path";
import { Type } from "typebox";

export const MAX_LINES = 2000;
export const MAX_BYTES = 50 * 1024;
export const GREP_MAX_LINE = 500;
const FIND_LIMIT = 1000;
const GREP_LIMIT = 100;
const LS_LIMIT = 500;
const SKIPPED = new Set(["node_modules", ".git"]);

/** Identity function that lets TypeScript infer execute's params from parameters. */
export function defineTool<P extends object>(tool: AgentTool<P>): AgentTool<P> {
	return tool;
}

function formatSize(bytes: number): string {
	if (bytes < 1024) return `${bytes}B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

interface Truncation {
	content: string;
	truncated: boolean;
	truncatedBy?: "lines" | "bytes";
	outputLines: number;
	firstLineExceedsLimit: boolean;
}

/** The first whole lines of content within maxLines and MAX_BYTES. */
function truncateHead(content: string, maxLines = MAX_LINES): Truncation {
	const lines = content.split("\n");
	if (content.endsWith("\n")) lines.pop();
	if (lines.length <= maxLines && Buffer.byteLength(content) <= MAX_BYTES) {
		return { content, truncated: false, outputLines: lines.length, firstLineExceedsLimit: false };
	}
	if (Buffer.byteLength(lines[0]) > MAX_BYTES) {
		return { content: "", truncated: true, truncatedBy: "bytes", outputLines: 0, firstLineExceedsLimit: true };
	}
	const kept: string[] = [];
	let bytes = 0;
	let truncatedBy: "lines" | "bytes" = "lines";
	for (let i = 0; i < lines.length && i < maxLines; i++) {
		const size = Buffer.byteLength(lines[i]) + (i > 0 ? 1 : 0);
		if (bytes + size > MAX_BYTES) {
			truncatedBy = "bytes";
			break;
		}
		kept.push(lines[i]);
		bytes += size;
	}
	if (kept.length >= maxLines) truncatedBy = "lines";
	return { content: kept.join("\n"), truncated: true, truncatedBy, outputLines: kept.length, firstLineExceedsLimit: false };
}

function checkAbort(signal: AbortSignal | undefined): void {
	if (signal?.aborted) throw new Error("Operation aborted");
}

function text(value: string) {
	return { content: [{ type: "text" as const, text: value }], details: undefined };
}

function withNotices(output: string, notices: string[]): string {
	return notices.length ? `${output}\n\n[${notices.join(". ")}]` : output;
}

const toPosix = (path: string) => path.split(sep).join("/");

/** The folder all four tools see, and the check that keeps them in it. */
class Folder {
	readonly root: string;
	constructor(root: string) {
		this.root = realpathSync(root);
	}

	contains(path: string): boolean {
		const rel = relative(this.root, path);
		return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
	}

	/** The absolute path a tool's path names: one leading `@` removed, resolved against the folder, symlinks followed. */
	resolve(given: string): string {
		let path = resolve(this.root, given.startsWith("@") ? given.slice(1) : given);
		if (existsSync(path)) path = realpathSync(path);
		if (!this.contains(path)) throw new Error(`${given} is outside the folder`);
		return path;
	}

	/** The real path of an entry found inside the folder, or undefined if it leads out of it or cannot be read. */
	real(path: string): string | undefined {
		try {
			const real = realpathSync(path);
			return this.contains(real) ? real : undefined;
		} catch {
			return undefined;
		}
	}
}

const readSchema = Type.Object({
	path: Type.String({ description: "Path to the file to read, relative to the folder" }),
	offset: Type.Optional(Type.Number({ description: "Line number to start reading from (1-indexed)" })),
	limit: Type.Optional(Type.Number({ description: "Maximum number of lines to read" })),
});

/** Reads a text file with the line number and a tab before each line, so lines can be pointed at without counting. */
export function readTool(root: string) {
	const folder = new Folder(root);
	return defineTool({
		name: "read",
		label: "read",
		description: `Read a text file. Each line is given with its line number and a tab before it. Output is truncated to ${MAX_LINES} lines or ${MAX_BYTES / 1024}KB (whichever is hit first). Use offset/limit for large files. When you need the full file, continue with offset until complete.`,
		parameters: readSchema,
		async execute(_id, { path, offset, limit }, signal) {
			checkAbort(signal);
			const file = folder.resolve(path);
			if (!existsSync(file)) throw new Error(`Path not found: ${path}`);
			if (!statSync(file).isFile()) throw new Error(`Not a file: ${path}`);
			const source = readFileSync(file, "utf8").split("\n");
			if (source.at(-1) === "") source.pop();
			const lines = source.map((line, i) => `${i + 1}\t${line}`).join("\n").split("\n");
			const start = offset ? Math.max(0, offset - 1) : 0;
			const total = lines.length;
			if (start >= total) throw new Error(`Offset ${offset} is beyond end of file (${total} lines total)`);
			const end = limit === undefined ? undefined : Math.min(start + limit, total);
			const truncation = truncateHead(lines.slice(start, end).join("\n"));
			const first = start + 1;
			if (truncation.firstLineExceedsLimit) {
				const size = formatSize(Buffer.byteLength(lines[start]));
				return text(`[Line ${first} is ${size}, exceeds ${formatSize(MAX_BYTES)} limit and cannot be shown.]`);
			}
			if (truncation.truncated) {
				const last = first + truncation.outputLines - 1;
				const by = truncation.truncatedBy === "lines" ? "" : ` (${formatSize(MAX_BYTES)} limit)`;
				return text(`${truncation.content}\n\n[Showing lines ${first}-${last} of ${total}${by}. Use offset=${last + 1} to continue.]`);
			}
			if (end !== undefined && end < total) {
				return text(`${truncation.content}\n\n[${total - end} more lines in file. Use offset=${end + 1} to continue.]`);
			}
			return text(truncation.content);
		},
	});
}

const grepSchema = Type.Object({
	pattern: Type.String({ description: "Search pattern (regex or literal string)" }),
	path: Type.Optional(Type.String({ description: "Directory or file to search (default: current directory)" })),
	glob: Type.Optional(
		Type.String({
			description:
				"Filter files by glob pattern, relative to path, e.g. '*.ts', 'src/**/*.ts' or '**/*.spec.ts'. A pattern without '/' matches file names at any depth",
		}),
	),
	ignoreCase: Type.Optional(Type.Boolean({ description: "Case-insensitive search (default: false)" })),
	literal: Type.Optional(Type.Boolean({ description: "Treat pattern as literal string instead of regex (default: false)" })),
	context: Type.Optional(Type.Number({ description: "Number of lines to show before and after each match (default: 0)" })),
	limit: Type.Optional(Type.Number({ description: "Maximum number of matches to return (default: 100)" })),
});

/** Files under dir (or dir itself if it is a file), sorted by name, without node_modules and .git, staying in the folder. */
function* walk(folder: Folder, dir: string, signal: AbortSignal | undefined, seen = new Set<string>()): Generator<string> {
	const real = folder.real(dir);
	if (!real || seen.has(real)) return;
	const stats = statSync(real);
	if (stats.isFile()) {
		yield dir;
		return;
	}
	if (!stats.isDirectory()) return;
	seen.add(real);
	for (const name of readdirSync(dir).sort()) {
		if (SKIPPED.has(name)) continue;
		checkAbort(signal);
		yield* walk(folder, join(dir, name), signal, seen);
	}
}

function globFilter(glob: string | undefined): (rel: string) => boolean {
	if (!glob) return () => true;
	const negated = glob.startsWith("!");
	let pattern = negated ? glob.slice(1) : glob;
	if (pattern.startsWith("./")) pattern = pattern.slice(2);
	const byName = !pattern.includes("/");
	return (rel) => matchesGlob(byName ? basename(rel) : rel, pattern) !== negated;
}

export function grepTool(root: string) {
	const folder = new Folder(root);
	return defineTool({
		name: "grep",
		label: "grep",
		description: `Search file contents for a pattern. Returns matching lines with file paths and line numbers. Output is truncated to ${GREP_LIMIT} matches or ${MAX_BYTES / 1024}KB (whichever is hit first). Long lines are truncated to ${GREP_MAX_LINE} chars.`,
		parameters: grepSchema,
		async execute(_id, { pattern, path, glob, ignoreCase, literal, context, limit }, signal) {
			checkAbort(signal);
			const given = path ?? ".";
			const target = folder.resolve(given);
			if (!existsSync(target)) throw new Error(`Path not found: ${given}`);
			let regex: RegExp;
			try {
				// Leading inline flags as ripgrep writes them, such as (?i), which JavaScript patterns do not take.
				const inline = literal ? undefined : /^\(\?([ims]+)\)/.exec(pattern);
				const flags = [...new Set([...(ignoreCase ? "i" : ""), ...(inline?.[1] ?? "")])].join("");
				regex = new RegExp(literal ? pattern.replace(/[.*+?^${}()|[\]\\/-]/g, "\\$&") : pattern.slice(inline?.[0].length ?? 0), flags);
			} catch (error) {
				throw new Error(`Invalid pattern: ${(error as Error).message}`);
			}
			const max = Math.max(1, Math.floor(limit ?? GREP_LIMIT));
			const around = Math.max(0, Math.floor(context ?? 0));
			const isFile = statSync(target).isFile();
			const wanted = globFilter(glob);
			const out: string[] = [];
			let count = 0;
			let more = false;
			let longLines = false;
			for (const file of walk(folder, target, signal)) {
				const rel = isFile ? basename(file) : toPosix(relative(target, file));
				if (!wanted(rel)) continue;
				const data = readFileSync(file);
				if (data.subarray(0, 8000).includes(0)) continue;
				const content = data.toString("utf8");
				const lines = content.split("\n");
				if (content.endsWith("\n")) lines.pop();
				const matches: number[] = [];
				lines.forEach((line, i) => {
					if (regex.test(line.endsWith("\r") ? line.slice(0, -1) : line)) matches.push(i);
				});
				if (!matches.length) continue;
				if (count >= max) {
					more = true;
					break;
				}
				const taken = new Set(matches.slice(0, max - count));
				if (taken.size < matches.length) more = true;
				count += taken.size;
				const shown = new Set<number>();
				for (const i of taken) {
					for (let j = Math.max(0, i - around); j <= Math.min(lines.length - 1, i + around); j++) shown.add(j);
				}
				for (const j of [...shown].sort((a, b) => a - b)) {
					let line = lines[j].endsWith("\r") ? lines[j].slice(0, -1) : lines[j];
					if (line.length > GREP_MAX_LINE) {
						line = `${line.slice(0, GREP_MAX_LINE)}... [truncated]`;
						longLines = true;
					}
					out.push(taken.has(j) ? `${rel}:${j + 1}: ${line}` : `${rel}-${j + 1}- ${line}`);
				}
				if (more) break;
			}
			if (!count) return text("No matches found");
			const truncation = truncateHead(out.join("\n"), Number.MAX_SAFE_INTEGER);
			const notices: string[] = [];
			if (more) notices.push(`${max} matches limit reached. Use limit=${max * 2} for more, or refine pattern`);
			if (truncation.truncated) notices.push(`${formatSize(MAX_BYTES)} limit reached`);
			if (longLines) notices.push(`Some lines truncated to ${GREP_MAX_LINE} chars. Use read tool to see full lines`);
			return text(withNotices(truncation.content, notices));
		},
	});
}

const findSchema = Type.Object({
	pattern: Type.String({ description: "Glob pattern to match files, e.g. '*.md', '**/*.txt', or '_web/**/*.md'" }),
	path: Type.Optional(Type.String({ description: "Folder to search in (default: the whole folder)" })),
	limit: Type.Optional(Type.Number({ description: "Maximum number of results (default: 1000)" })),
});

export function findTool(root: string) {
	const folder = new Folder(root);
	return defineTool({
		name: "find",
		label: "find",
		description: `Search for files by glob pattern. Returns matching paths relative to the search folder. Output is truncated to ${FIND_LIMIT} results or ${MAX_BYTES / 1024}KB (whichever is hit first).`,
		parameters: findSchema,
		async execute(_id, { pattern, path, limit }, signal) {
			checkAbort(signal);
			const given = path ?? ".";
			const dir = folder.resolve(given);
			if (!existsSync(dir)) throw new Error(`Path not found: ${given}`);
			const bare = pattern.replace(/^\/+/, "");
			if (/(^|[\\/{,])\.\.([\\/},]|$)/.test(bare)) throw new Error(`${pattern} leaves the folder: use path to pick a folder inside it`);
			const glob = bare.startsWith("**") ? bare : `**/${bare}`;
			const found = globSync(glob, { cwd: dir, exclude: ["**/node_modules/**", "**/.git/**"] })
				.filter((p) => folder.real(join(dir, p)))
				.map(toPosix)
				.sort();
			checkAbort(signal);
			if (!found.length) return text("No files found matching pattern");
			const max = Math.max(1, Math.floor(limit ?? FIND_LIMIT));
			const truncation = truncateHead(found.slice(0, max).join("\n"), Number.MAX_SAFE_INTEGER);
			const notices: string[] = [];
			if (found.length > max) notices.push(`${max} results limit reached. Use limit=${max * 2} for more, or refine pattern`);
			if (truncation.truncated) notices.push(`${formatSize(MAX_BYTES)} limit reached`);
			return text(withNotices(truncation.content, notices));
		},
	});
}

const lsSchema = Type.Object({
	path: Type.Optional(Type.String({ description: "Folder to list (default: the whole folder)" })),
	limit: Type.Optional(Type.Number({ description: "Maximum number of entries to return (default: 500)" })),
});

/** When a source was last changed, or when a web page was fetched. */
export interface Dated {
	what: "changed" | "fetched";
	at: Date;
}

/** A day as the person's calendar has it: 2026-12-03. */
export const isoDay = (at: Date) => `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, "0")}-${String(at.getDate()).padStart(2, "0")}`;

/** dated: the date of the source an entry is, by its path relative to the root, shown after the entry. */
export function lsTool(root: string, dated?: (path: string) => Dated | undefined) {
	const folder = new Folder(root);
	return defineTool({
		name: "ls",
		label: "ls",
		description: `List a folder. Returns entries sorted alphabetically, with '/' after folders and, after a source, the day it was last changed or fetched. Includes dotfiles. Output is truncated to ${LS_LIMIT} entries or ${MAX_BYTES / 1024}KB (whichever is hit first).`,
		parameters: lsSchema,
		async execute(_id, { path, limit }, signal) {
			checkAbort(signal);
			const given = path ?? ".";
			const dir = folder.resolve(given);
			if (!existsSync(dir)) throw new Error(`Path not found: ${given}`);
			if (!statSync(dir).isDirectory()) throw new Error(`Not a directory: ${given}`);
			const max = Math.max(1, Math.floor(limit ?? LS_LIMIT));
			const entries = readdirSync(dir).sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
			const results: string[] = [];
			let more = false;
			for (const entry of entries) {
				if (results.length >= max) {
					more = true;
					break;
				}
				const real = folder.real(join(dir, entry));
				if (!real) continue;
				try {
					const name = statSync(real).isDirectory() ? `${entry}/` : entry;
					const date = dated?.(relative(folder.root, join(dir, entry)).split(sep).join("/"));
					results.push(date ? `${name}  (${date.what} ${isoDay(date.at)})` : name);
				} catch {}
			}
			if (!results.length) return text("(empty directory)");
			const truncation = truncateHead(results.join("\n"), Number.MAX_SAFE_INTEGER);
			const notices: string[] = [];
			if (more) notices.push(`${max} entries limit reached. Use limit=${max * 2} for more`);
			if (truncation.truncated) notices.push(`${formatSize(MAX_BYTES)} limit reached`);
			return text(withNotices(truncation.content, notices));
		},
	});
}

/** read, grep, find, ls: the guide's file tools, in that order. */
export function fileTools(root: string, dated?: (path: string) => Dated | undefined): AgentTool[] {
	return [readTool(root), grepTool(root), findTool(root), lsTool(root, dated)];
}
