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

interface Manifest {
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
function readManifest(file: string): Manifest | undefined {
	try {
		return JSON.parse(readFileSync(file, "utf8")) as Manifest;
	} catch {
		return undefined;
	}
}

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

	constructor(root: string, data: string) {
		this.root = root;
		this.data = data;
		// native: on a case-insensitive disk it gives the path's real case, so one folder has one key however it is typed.
		this.realRoot = realpathSync.native(root);
		this.stateDir = join(data, "folders", createHash("sha256").update(this.realRoot).digest("hex").slice(0, 16));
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
			exclude: (entry) => entry.name.startsWith(".") || (entry.isDirectory() && SKIP_DIRS.has(entry.name)),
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
		writeFileSync(temp, JSON.stringify(this.manifest, null, 1), PRIVATE_FILE);
		renameSync(temp, this.manifestFile);
	}
}
