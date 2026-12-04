// What omo keeps in its store, for the person to see and manage from the app: the record, records set aside, and the
// rest (copies of sources, captures of notes, renders). Sign-ins and settings live in the settings folder, not here.
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

const RECORD = "ledger.jsonl";
const ASIDE = /^ledger-.+\.jsonl$/;

export interface StoreView {
	dir: string;
	/** Bytes of everything in the store. */
	bytes: number;
	record?: { bytes: number; entries: number; started?: string };
	/** Records set aside, oldest first. */
	aside: { name: string; bytes: number }[];
}

const sizeOf = (path: string): number => {
	const stat = statSync(path, { throwIfNoEntry: false });
	if (!stat) return 0;
	if (!stat.isDirectory()) return stat.size;
	return readdirSync(path).reduce((sum, name) => sum + sizeOf(join(path, name)), 0);
};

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
	return { dir, bytes: sizeOf(dir), record, aside };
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
	return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
}
