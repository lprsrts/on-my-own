// What omo keeps in its store, for the person to see and manage from the app: the record, records set aside, and the
// rest (copies of sources, captures of notes, renders). Sign-ins and settings live in the settings folder, not here.
import { existsSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { forgetFolder, type LedgerEvent, moveFolder, owners, parseRecord, rewriteRecord } from "./ledger.ts";
import { type Manifest, readManifest, stateDirOf } from "./room.ts";

const RECORD = "ledger.jsonl";
const ASIDE = /^ledger-.+\.jsonl$/;

export interface StoreView {
	dir: string;
	record?: { bytes: number; entries: number; started?: string };
	/** Records set aside, oldest first. */
	aside: { name: string; bytes: number }[];
}

const sizeOf = (path: string): number => statSync(path, { throwIfNoEntry: false })?.size ?? 0;

export function viewStore(dir: string): StoreView {
	const file = join(dir, RECORD);
	let record: StoreView["record"];
	if (existsSync(file)) {
		const lines = readFileSync(file, "utf8").split("\n").filter((l) => l.trim());
		let started: string | undefined;
		try {
			started = (JSON.parse(lines[0] ?? "") as { at?: string }).at;
		} catch {}
		record = { bytes: sizeOf(file), entries: Math.max(0, lines.length - 1), started };
	}
	const aside = existsSync(dir) ? readdirSync(dir).filter((n) => ASIDE.test(n)).sort().map((name) => ({ name, bytes: sizeOf(join(dir, name)) })) : [];
	return { dir, record, aside };
}

/**
 * Bytes of everything in the store. The store holds a reading copy of every page of every PDF read, so it can be
 * tens of thousands of files: they are counted without holding up the screen.
 */
export async function storeBytes(path: string): Promise<number> {
	const stat = await lstat(path).catch(() => undefined);
	if (!stat) return 0;
	if (!stat.isDirectory()) return stat.size;
	const names = await readdir(path).catch(() => [] as string[]);
	let sum = 0;
	for (const name of names) sum += await storeBytes(join(path, name));
	return sum;
}

/** Moves the record aside, named for when it was set aside, so the next start begins a new one. Returns its name. */
export function setAside(dir: string): string {
	const name = `ledger-${new Date().toISOString().replaceAll(":", "-")}.jsonl`;
	renameSync(join(dir, RECORD), join(dir, name));
	return name;
}

/** Deletes the records set aside, for good. */
export function deleteAside(dir: string): void {
	for (const { name } of viewStore(dir).aside) rmSync(join(dir, name));
}

/** Deletes everything in the store, for good: records, copies of sources, captures of notes, renders. */
export function deleteStore(dir: string): void {
	rmSync(dir, { recursive: true, force: true });
}

export function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 ** 2) return `${Math.round(bytes / 1024)} KB`;
	if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
	return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

/** A folder the store knows: by its copies of the folder's sources, by its part of the record, or both. */
export interface FolderInfo {
	/** Its key in the store. */
	key: string;
	/** Where it is, when the store knows. */
	root?: string;
	/** Its path is still there. */
	exists: boolean;
	queries: number;
	reads: number;
	notes: number;
	/** When something was last done in it, or its copies were last made. */
	used?: string;
	/** It has copies in the store. */
	copies: boolean;
}

const FOLDERS = "folders";

/**
 * Every folder the store knows, the one used last first. A folder's path is in its copies' manifest; one made before
 * the path was kept is found from where the record says its sources were.
 */
export function listFolders(data: string, events: readonly LedgerEvent[]): FolderInfo[] {
	const places = new Map(events.flatMap((e) => (e.kind === "source" ? [[e.id, e.place] as const] : [])));
	const byKey = new Map<string, FolderInfo>();
	const folder = (key: string): FolderInfo => {
		let info = byKey.get(key);
		if (!info) byKey.set(key, (info = { key, exists: false, queries: 0, reads: 0, notes: 0, copies: false }));
		return info;
	};
	const dir = join(data, FOLDERS);
	for (const key of existsSync(dir) ? readdirSync(dir) : []) {
		const info = folder(key);
		info.copies = true;
		const manifest = readManifest(join(dir, key, "room.json"));
		info.root = manifest?.root ?? rootFromSources(manifest, places);
		const made = statSync(join(dir, key), { throwIfNoEntry: false })?.mtime;
		if (made) info.used = made.toISOString();
	}
	const who = owners(events);
	const queries = new Map<string, Set<string>>();
	events.forEach((e, i) => {
		const key = who[i]?.folder;
		if (!key) return;
		const info = folder(key);
		if (e.kind === "query") queries.set(key, (queries.get(key) ?? new Set()).add(e.id));
		if (e.kind === "read") info.reads++;
		if (e.kind === "note") info.notes++;
		if (!info.used || e.at > info.used) info.used = e.at;
	});
	for (const [key, ids] of queries) folder(key).queries = ids.size;
	for (const info of byKey.values()) info.exists = info.root !== undefined && existsSync(info.root);
	return [...byKey.values()].sort((a, b) => (b.used ?? "").localeCompare(a.used ?? ""));
}

/** A folder's path from where the record says one of its files was: that path without the file's place in the folder. */
function rootFromSources(manifest: Manifest | undefined, places: ReadonlyMap<string, string>): string | undefined {
	for (const [rel, entry] of Object.entries(manifest?.local ?? {})) {
		const place = places.get(entry.source);
		if (place?.endsWith(`/${rel}`)) return place.slice(0, -rel.length - 1);
	}
	return undefined;
}

/**
 * Deletes a folder's part of the record for good, and with "all" its copies too: the reading copies, page images,
 * and the web pages it added that no other folder has. Returns how many entries of the record went.
 */
export function deleteFolder(data: string, key: string, what: "history" | "all"): number {
	const removed = rewriteRecord(data, forgetFolder(key));
	if (what === "all") {
		const mine = join(data, FOLDERS, key);
		const pages = Object.values(readManifest(join(mine, "room.json"))?.web ?? {}).map((w) => w.snapshot);
		rmSync(mine, { recursive: true, force: true });
		const others = webOriginalsInUse(data);
		for (const page of pages) if (!others.has(page)) rmSync(join(data, page), { force: true });
	}
	deleteUnusedCaptures(data);
	return removed;
}

/** The saved web pages some folder's copies use, relative to the store. */
function webOriginalsInUse(data: string): Set<string> {
	const dir = join(data, FOLDERS);
	return new Set(
		(existsSync(dir) ? readdirSync(dir) : []).flatMap((key) => Object.values(readManifest(join(dir, key, "room.json"))?.web ?? {}).map((w) => w.snapshot)),
	);
}

/** Deletes the files of notes that no note or source left in the record was read from. */
function deleteUnusedCaptures(data: string): void {
	const dir = join(data, "captures");
	if (!existsSync(dir)) return;
	const file = join(data, RECORD);
	const events = existsSync(file) ? parseRecord(readFileSync(file, "utf8")) : [];
	const used = new Set(events.flatMap((e) => (e.kind === "transcribed" ? e.files.map((f) => f.stored) : [])));
	for (const name of readdirSync(dir)) if (!used.has(join("captures", name))) rmSync(join(dir, name), { force: true });
}

/**
 * What can go without losing anything: page images made before they were kept per folder, saved web pages no folder
 * uses, and files of notes the record no longer has. Returns the bytes freed.
 */
export async function deleteUnused(data: string): Promise<number> {
	let freed = 0;
	const gone = async (path: string) => {
		freed += await storeBytes(path);
		rmSync(path, { recursive: true, force: true });
	};
	await gone(join(data, "renders"));
	const web = join(data, "web");
	const inUse = webOriginalsInUse(data);
	for (const name of existsSync(web) ? readdirSync(web) : []) if (!inUse.has(join("web", name))) await gone(join(web, name));
	const captures = join(data, "captures");
	const before = await storeBytes(captures);
	deleteUnusedCaptures(data);
	freed += before - (await storeBytes(captures));
	return freed;
}

/** A folder the store knows whose path is gone and whose files are in the folder being opened: it was moved here. */
export interface Moved {
	key: string;
	root?: string;
	/** Of its files, how many are here, at the same place in the folder and the same size. */
	found: number;
	files: number;
	queries: number;
}

/** Most of a moved folder's files must be found at their places for it to be taken as moved. */
const MOVED_SHARE = 0.8;

/**
 * The folder this one was moved from, if the store knows one: none when this folder has its own part of the store.
 * A folder whose path is still there is not one moved, but a copy, which keeps a history of its own.
 */
export function findMoved(root: string, data: string): Moved | undefined {
	const realRoot = realpathSync.native(root);
	const here = stateDirOf(data, realRoot);
	if (existsSync(join(here, "room.json"))) return undefined;
	const file = join(data, RECORD);
	const events = existsSync(file) ? parseRecord(readFileSync(file, "utf8")) : [];
	let best: Moved | undefined;
	for (const folder of listFolders(data, events)) {
		if (!folder.copies || folder.exists || folder.root === realRoot) continue;
		const local = Object.entries(readManifest(join(data, FOLDERS, folder.key, "room.json"))?.local ?? {});
		if (!local.length) continue;
		const found = local.filter(([rel, entry]) => statSync(join(realRoot, rel), { throwIfNoEntry: false })?.size === entry.size).length;
		if (found / local.length < MOVED_SHARE || (best && found / local.length <= best.found / best.files)) continue;
		best = { key: folder.key, root: folder.root, found, files: local.length, queries: folder.queries };
	}
	return best;
}

/** Makes a moved folder's copies and part of the record this folder's, as if it had always been here. */
export function adoptMoved(root: string, data: string, from: string): void {
	const to = stateDirOf(data, realpathSync.native(root));
	rmSync(to, { recursive: true, force: true });
	renameSync(join(data, FOLDERS, from), to);
	rewriteRecord(data, moveFolder(from, basename(to)));
}
