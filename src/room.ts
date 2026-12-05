// The reading room: a folder of plain-text reading copies of every source, which is all the hidden guide sees.
//   notes.md                 -> notes.md            (copied)
//   slides.pdf               -> slides.pdf/p0001.txt, p0002.txt, ...
//   https://host/path        -> _web/host/path.md   (or a .pdf folder)
//   photo.jpg                -> photo.jpg           (the text a model read in it, kept by content under readings/)
// The room of each sources folder is kept in the person's store, under folders/<hash of the folder's path>; web
// originals, page images and readings of images are shared by every folder. Nothing is written into the sources
// folder, except a file the person adds to it.
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, globSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { kindOf, mediaType } from "./media.ts";
import { extractPdf } from "./pdf.ts";
import type { Dated } from "./tools.ts";
import { fingerprint, type SourceViews } from "./units.ts";
import { fetchSource, pageToMarkdown } from "./web.ts";

const MAX_TEXT_BYTES = 1_000_000;
const WEB_DIR = "_web";
const SKIP_DIRS = new Set(["node_modules", WEB_DIR]);

/** A source as the person's record knows it: its id, a fingerprint it had, and where it was (a path or an address). */
export interface SourceRecord {
	id: string;
	fingerprint: string;
	place: string;
}

interface Identity {
	/** Of the reading copy's text, so the same text found elsewhere is the same source. */
	fingerprint: string;
	source: string;
}

interface LocalEntry extends Identity {
	mtimeMs: number;
	size: number;
	kind: "text" | "pdf" | "image";
}

interface WebEntry extends Identity {
	kind: "html" | "pdf";
	fetchedAt: string;
	hash: string;
	/** Saved original, relative to the store. */
	snapshot: string;
	/** Reading copy, relative to the room. */
	view: string;
}

export interface Manifest {
	/** The folder's real path, so the store can name it. Missing in manifests from before it was kept. */
	root?: string;
	local: Record<string, LocalEntry>;
	web: Record<string, WebEntry>;
}

export type Origin =
	| { kind: "text"; label: string; href: string }
	| { kind: "pdf"; label: string; href: string; file: string; page: number }
	| { kind: "image"; label: string; href: string; file: string }
	| { kind: "web"; label: string; url: string };

const isImage = (path: string) => {
	const type = mediaType(path);
	return type !== undefined && kindOf(type) === "image";
};

const pageFile = (page: number) => `p${String(page).padStart(4, "0")}.txt`;
const PAGE_VIEW = /^(.*)\/p(\d{4})\.txt$/;

const PRIVATE_DIR = { recursive: true, mode: 0o700 } as const;
const PRIVATE_FILE = { mode: 0o600 } as const;

/** A PDF view's page files, in order. */
function pageViews(dir: string, view: string): string[] {
	const folder = join(dir, view);
	return (existsSync(folder) ? readdirSync(folder) : [])
		.filter((f) => /^p\d{4}\.txt$/.test(f))
		.sort()
		.map((f) => `${view}/${f}`);
}

/** A manifest, or nothing when it is missing or cut off: it is a cache, which sync rebuilds. */
export function readManifest(file: string): Manifest | undefined {
	try {
		return JSON.parse(readFileSync(file, "utf8")) as Manifest;
	} catch {
		return undefined;
	}
}

/** A folder's part of the store, keyed by the folder's real path. */
export const stateDirOf = (data: string, realRoot: string) => join(data, "folders", createHash("sha256").update(realRoot).digest("hex").slice(0, 16));

/** Files and folders a sources folder's reading copies leave out. */
const leftOut = (name: string, directory: boolean) => name.startsWith(".") || (directory && SKIP_DIRS.has(name));

/** Files to read in one part of a folder: the folder's own files, or one subfolder and everything under it. */
export interface Part {
	/** The subfolder's name; empty for the folder's own files. */
	name: string;
	files: number;
	bytes: number;
	pdfs: number;
	images: number;
	/** It has more files than were counted. */
	more: boolean;
}

/** What opening a folder would read: the files new or changed since omo last read it, counted without reading any. */
export interface Survey {
	root: string;
	files: number;
	bytes: number;
	pdfs: number;
	images: number;
	/** Some part has more files than were counted. */
	more: boolean;
	/** Files read before and unchanged since. */
	unchanged: number;
	/** Parts with files to read, the most files first. */
	parts: Part[];
	/**
	 * The folders, at any depth, that hold the most PDFs to read directly, relative to the folder: where its sources
	 * likely are. None is inside another; each counts every PDF inside it.
	 */
	sources: { path: string; pdfs: number }[];
}

/**
 * At most `limit` files are counted, so a huge folder is surveyed in about the same time as a small one. Each folder
 * counts its own files first and shares what is left of its limit evenly among its subfolders, so the count reaches
 * every corner of the folder instead of spending it all in the first deep one.
 */
export function surveyFolder(root: string, data: string, limit = 20_000): Survey {
	const realRoot = realpathSync.native(root);
	const known = readManifest(join(stateDirOf(data, realRoot), "room.json"))?.local ?? {};
	const survey: Survey = { root, files: 0, bytes: 0, pdfs: 0, images: 0, more: false, unchanged: 0, parts: [], sources: [] };
	const pdfsIn = new Map<string, number>();
	const read = (dir: string) => {
		try {
			return readdirSync(dir, { withFileTypes: true }).filter((e) => !leftOut(e.name, e.isDirectory()));
		} catch {
			return [];
		}
	};
	/** Counts what is in `dir` into `part`, up to `budget` files; gives back how many it counted. */
	const count = (part: Part, dir: string, budget: number, deep: boolean): number => {
		const entries = read(dir);
		let used = 0;
		for (const entry of entries) {
			if (!entry.isFile()) continue;
			if (used >= budget) {
				part.more = true;
				return used;
			}
			used++;
			const abs = join(dir, entry.name);
			const stat = statSync(abs, { throwIfNoEntry: false });
			if (!stat) continue;
			const was = known[relative(root, abs).split(sep).join("/")];
			if (was && was.mtimeMs === stat.mtimeMs && was.size === stat.size) {
				survey.unchanged++;
				continue;
			}
			const pdf = entry.name.toLowerCase().endsWith(".pdf"), image = isImage(entry.name);
			if (!pdf && !image && stat.size > MAX_TEXT_BYTES) continue;
			part.files++;
			part.bytes += stat.size;
			if (pdf) {
				part.pdfs++;
				pdfsIn.set(dir, (pdfsIn.get(dir) ?? 0) + 1);
			}
			if (image) part.images++;
		}
		if (!deep) return used;
		const dirs = entries.filter((e) => e.isDirectory());
		for (const [i, entry] of dirs.entries()) {
			const share = Math.floor((budget - used) / (dirs.length - i));
			if (share < 1) {
				part.more = true;
				break;
			}
			used += count(part, join(dir, entry.name), share, true);
		}
		return used;
	};
	const part = (name: string): Part => ({ name, files: 0, bytes: 0, pdfs: 0, images: 0, more: false });
	const own = part("");
	let left = limit - count(own, root, limit, false);
	const parts = [own];
	const dirs = read(root).filter((e) => e.isDirectory());
	for (const [i, entry] of dirs.entries()) {
		const p = part(entry.name);
		parts.push(p);
		const share = Math.floor(left / (dirs.length - i));
		if (share < 1) p.more = true;
		else left -= count(p, join(root, entry.name), share, true);
	}
	for (const p of parts) {
		survey.files += p.files;
		survey.bytes += p.bytes;
		survey.pdfs += p.pdfs;
		survey.images += p.images;
		survey.more ||= p.more;
	}
	survey.parts = parts.filter((p) => p.files || p.more).sort((a, b) => b.files - a.files);
	const inside = (a: string, b: string) => a === b || a.startsWith(b + sep);
	for (const [dir, pdfs] of [...pdfsIn].sort((a, b) => b[1] - a[1])) {
		if (dir === root || survey.sources.length === 4) continue;
		const path = relative(root, dir);
		if (survey.sources.some((s) => inside(path, s.path) || inside(s.path, path))) continue;
		survey.sources.push({ path, pdfs });
	}
	// Each offered folder with every PDF inside it, as the person would get by opening it.
	for (const source of survey.sources) {
		const dir = join(root, source.path);
		source.pdfs = [...pdfsIn].reduce((sum, [d, n]) => sum + (inside(d, dir) ? n : 0), 0);
	}
	return survey;
}

/**
 * More to read than a sources folder usually holds: worth asking first. Once a big folder is read, what is left to
 * read is what changed, so it is not asked about again.
 */
export const tooMuch = (s: Survey) => s.files > 1000 || s.bytes > 500 * 1024 ** 2;

export class Room {
	readonly root: string;
	/** The person's store. */
	readonly data: string;
	/** This folder's part of the store. */
	readonly stateDir: string;
	readonly dir: string;
	private manifest: Manifest = { local: {}, web: {} };
	private readonly manifestFile: string;
	private readonly realRoot: string;
	private known: readonly SourceRecord[] = [];
	/** Images in the folder that no model has read yet, as of the last sync, relative to the folder. */
	unread: string[] = [];

	/**
	 * A folder's room as the store keeps it, read without the folder: for one that is not open, or no longer there.
	 * Undefined when the store has no copies of it.
	 */
	static stored(data: string, key: string, root?: string): Room | undefined {
		const manifest = readManifest(join(data, "folders", key, "room.json"));
		return manifest && new Room(manifest.root ?? root ?? join(data, "folders", key), data, key);
	}

	constructor(root: string, data: string, key?: string) {
		this.root = root;
		this.data = data;
		// native: on a case-insensitive disk it gives the path's real case, so one folder has one key however it is typed.
		this.realRoot = key ? root : realpathSync.native(root);
		this.stateDir = key ? join(data, "folders", key) : stateDirOf(data, this.realRoot);
		this.dir = join(this.stateDir, "room");
		this.manifestFile = join(this.stateDir, "room.json");
		mkdirSync(this.dir, PRIVATE_DIR);
		this.manifest = readManifest(this.manifestFile) ?? this.manifest;
	}

	/**
	 * Bring the reading copies up to date with the sources folder. `records` is every source the person's record
	 * holds: a file whose text is known keeps that source, an edited file keeps its own, and a file at a known place
	 * is a new version of the source that was there.
	 */
	sync(records: readonly SourceRecord[] = []): { sources: number; skipped: string[] } {
		this.known = records;
		const seen = new Set<string>();
		const skipped: string[] = [];
		this.unread = [];
		const entries = globSync("**", {
			cwd: this.root,
			withFileTypes: true,
			exclude: (entry) => leftOut(entry.name, entry.isDirectory()),
		});
		for (const entry of entries) {
			if (!entry.isFile()) continue;
			const abs = join(entry.parentPath, entry.name);
			const rel = relative(this.root, abs).split(sep).join("/");
			const stat = statSync(abs);
			const known = this.manifest.local[rel];
			if (known && known.mtimeMs === stat.mtimeMs && known.size === stat.size) {
				seen.add(rel);
				continue;
			}
			// Too big to be text, and not a PDF or an image: not a source, so not read at all.
			if (stat.size > MAX_TEXT_BYTES && !isImage(rel) && !rel.toLowerCase().endsWith(".pdf")) continue;
			try {
				const bytes = readFileSync(abs);
				const image = isImage(rel);
				if (image && this.reading(bytes) === undefined) {
					this.unread.push(rel);
					continue;
				}
				const view = this.makeView(rel, bytes);
				if (!view) continue;
				const identity = this.identify(view.texts, join(this.realRoot, rel), known?.source);
				this.manifest.local[rel] = { mtimeMs: stat.mtimeMs, size: stat.size, kind: view.kind, ...identity };
				seen.add(rel);
			} catch (error) {
				skipped.push(`${rel}: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
		for (const rel of Object.keys(this.manifest.local)) {
			if (seen.has(rel)) continue;
			rmSync(join(this.dir, rel), { recursive: true, force: true });
			delete this.manifest.local[rel];
		}
		this.save();
		return { sources: seen.size + Object.keys(this.manifest.web).length, skipped };
	}

	/** Fetch a web page or PDF, keep the original, and add its reading copy. Returns the copy's path in the room. */
	async addWeb(address: string): Promise<string> {
		// A "#section" names a place in the same page, so it is not part of the key.
		const parsed = URL.parse(address);
		if (parsed) parsed.hash = "";
		const url = parsed?.href ?? address;
		const known = this.manifest.web[url];
		if (known) return known.view;
		const { kind, bytes } = this.savedWeb(url) ?? (await fetchSource(url));
		const hash = createHash("sha256").update(bytes).digest("hex");
		const snapshot = join("web", `${hash.slice(0, 16)}.${kind}`);
		this.saveOriginal(snapshot, bytes);

		const { host, pathname } = new URL(url);
		const slug = pathname.replace(/\.(html?|pdf)$/i, "").replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
		const base = `${WEB_DIR}/${host}/${slug || "index"}-${hash.slice(0, 6)}`;
		let view: string;
		let texts: string[];
		if (kind === "pdf") {
			view = `${base}.pdf`;
			texts = this.writePages(view, bytes);
		} else {
			view = `${base}.md`;
			const markdown = await pageToMarkdown(Buffer.from(bytes).toString("utf8"), url);
			if (!markdown) throw new Error(`${url}: no readable text found`);
			this.write(view, markdown);
			texts = [markdown];
		}
		const identity = this.identify(texts, url);
		this.manifest.web[url] = { kind, fetchedAt: new Date().toISOString(), hash, snapshot, view, ...identity };
		this.save();
		return view;
	}

	/** A page another folder already fetched: its original is in the store, so it is not fetched again. */
	private savedWeb(url: string): { kind: "html" | "pdf"; bytes: Uint8Array } | undefined {
		const folders = join(this.data, "folders");
		for (const folder of existsSync(folders) ? readdirSync(folders) : []) {
			const entry = readManifest(join(folders, folder, "room.json"))?.web?.[url];
			if (entry && existsSync(join(this.data, entry.snapshot))) return { kind: entry.kind, bytes: readFileSync(join(this.data, entry.snapshot)) };
		}
		return undefined;
	}

	/** Where a reading copy came from, for labels and links. */
	describe(view: string): Origin {
		const pageMatch = PAGE_VIEW.exec(view);
		const container = pageMatch ? pageMatch[1] : view;
		const page = pageMatch ? Number(pageMatch[2]) : undefined;

		for (const [url, entry] of Object.entries(this.manifest.web)) {
			if (entry.view !== container) continue;
			if (entry.kind === "pdf" && page) {
				const file = join(this.data, entry.snapshot);
				return { kind: "pdf", label: `${url} · page ${page}`, href: `${url}#page=${page}`, file, page };
			}
			return { kind: "web", label: url, url };
		}
		if (this.manifest.local[view]?.kind === "image") {
			const file = join(this.root, view);
			return { kind: "image", label: view, href: pathToFileURL(file).href, file };
		}
		if (page && this.manifest.local[container]?.kind === "pdf") {
			const file = join(this.root, container);
			return { kind: "pdf", label: `${container} · page ${page}`, href: `${pathToFileURL(file).href}#page=${page}`, file, page };
		}
		return { kind: "text", label: view, href: pathToFileURL(join(this.root, view)).href };
	}

	/** When the source a reading copy (or a PDF's folder of pages) came from was last changed, or fetched from the web. */
	dated(view: string): Dated | undefined {
		const local = this.manifest.local[view];
		if (local) return { what: "changed", at: new Date(local.mtimeMs) };
		const web = Object.values(this.manifest.web).find((e) => e.view === view);
		return web && { what: "fetched", at: new Date(web.fetchedAt) };
	}

	/** Every source in this room with its reading copies in order, for the catalog and the person's record. */
	sources(): (SourceRecord & SourceViews)[] {
		return [
			...Object.entries(this.manifest.local).map(([rel, e]) => ({
				id: e.source,
				fingerprint: e.fingerprint,
				place: join(this.realRoot, rel),
				name: rel,
				views: e.kind === "pdf" ? pageViews(this.dir, rel) : [rel],
			})),
			...Object.entries(this.manifest.web).map(([url, e]) => ({
				id: e.source,
				fingerprint: e.fingerprint,
				place: url,
				name: e.view,
				views: e.kind === "pdf" ? pageViews(this.dir, e.view) : [e.view],
			})),
		];
	}

	/** A source's id is the start of the first fingerprint it was seen with, and it keeps that id across edits. */
	private identify(texts: string[], place: string, previous?: string): Identity {
		const print = fingerprint(texts);
		const source =
			this.known.find((s) => s.fingerprint === print)?.id ??
			previous ??
			this.known.find((s) => s.place === place)?.id ??
			`s_${print.slice(0, 16)}`;
		return { fingerprint: print, source };
	}

	/** What a model read in an image with these bytes, from any folder, or undefined when none has. */
	reading(bytes: Uint8Array): string | undefined {
		const file = join(this.data, "readings", `${createHash("sha256").update(bytes).digest("hex")}.txt`);
		return existsSync(file) ? readFileSync(file, "utf8") : undefined;
	}

	/** Keeps what a model read in an image, by its content, so the image is read once in every folder. */
	saveReading(bytes: Uint8Array, text: string): void {
		mkdirSync(join(this.data, "readings"), PRIVATE_DIR);
		writeFileSync(join(this.data, "readings", `${createHash("sha256").update(bytes).digest("hex")}.txt`), text, PRIVATE_FILE);
	}

	/**
	 * A file the person adds: one inside the folder stays where it is; one outside is copied into the folder's top,
	 * under a name of its own if that name is taken by another file. Returns its path relative to the folder.
	 */
	addFile(path: string): string {
		const inside = relative(this.realRoot, realpathSync.native(path));
		if (!inside.startsWith("..") && !isAbsolute(inside)) return inside.split(sep).join("/");
		const bytes = readFileSync(path);
		const ending = extname(path);
		const stem = basename(path, ending);
		for (let n = 1; ; n++) {
			const name = n === 1 ? `${stem}${ending}` : `${stem} (${n})${ending}`;
			const target = join(this.root, name);
			if (existsSync(target)) {
				if (readFileSync(target).equals(bytes)) return name;
				continue;
			}
			copyFileSync(path, target);
			return name;
		}
	}

	private makeView(rel: string, bytes: Buffer): { kind: "text" | "pdf" | "image"; texts: string[] } | undefined {
		if (isImage(rel)) {
			const text = this.reading(bytes) ?? "";
			this.write(rel, text);
			return { kind: "image", texts: [text] };
		}
		if (rel.toLowerCase().endsWith(".pdf")) {
			rmSync(join(this.dir, rel), { recursive: true, force: true });
			return { kind: "pdf", texts: this.writePages(rel, bytes) };
		}
		if (bytes.length > MAX_TEXT_BYTES || bytes.includes(0)) return undefined;
		this.write(rel, bytes);
		return { kind: "text", texts: [bytes.toString("utf8")] };
	}

	private writePages(view: string, bytes: Uint8Array): string[] {
		const pages = extractPdf(bytes);
		pages.forEach((text, index) => this.write(`${view}/${pageFile(index + 1)}`, text));
		return pages;
	}

	private saveOriginal(snapshot: string, bytes: Uint8Array): void {
		mkdirSync(join(this.data, "web"), PRIVATE_DIR);
		writeFileSync(join(this.data, snapshot), bytes, PRIVATE_FILE);
	}

	private write(view: string, content: string | Uint8Array): void {
		const file = join(this.dir, view);
		mkdirSync(dirname(file), PRIVATE_DIR);
		writeFileSync(file, content, PRIVATE_FILE);
	}

	/** Written whole and then renamed into place, so a crash mid-write leaves the old manifest, not a torn one. */
	private save(): void {
		const temp = `${this.manifestFile}.${process.pid}`;
		writeFileSync(temp, JSON.stringify({ ...this.manifest, root: this.realRoot }, null, 1), PRIVATE_FILE);
		renameSync(temp, this.manifestFile);
	}
}
