// Sign-ins (auth.json): one JSON object, provider id -> credential, written as before so earlier sign-ins keep working.
// Every change holds a lock on the file, in this process and across processes, so two omo processes refreshing a
// sign-in at once cannot lose either's tokens.
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { AuthOperationOptions, Credential, CredentialInfo, CredentialStore } from "@earendil-works/pi-ai";
import { lock } from "proper-lockfile";

type Stored = Record<string, Credential>;

/** A lock not refreshed for this long belongs to a process that died, and is taken over. */
const STALE_MS = 30_000;
/** How long to wait for another process's lock: long enough for a dead holder's lock to go stale. */
const WAIT_MS = 2 * STALE_MS;

// One queue per file, shared by every store of that file.
const queues = new Map<string, Promise<unknown>>();

/** Runs task after every earlier task of key; an abort stops the wait, not a task that has started. */
function serialize<T>(key: string, task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
	const previous = queues.get(key) ?? Promise.resolve();
	const free = new Promise<void>((resolve, reject) => {
		const onAbort = () => reject(signal?.reason);
		signal?.addEventListener("abort", onAbort, { once: true });
		void previous.then(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		});
	});
	const run = free.then(task);
	const tail = Promise.allSettled([previous, run]);
	queues.set(key, tail);
	void tail.then(() => {
		if (queues.get(key) === tail) queues.delete(key);
	});
	return run;
}

/** Waits, at most ms, for every change already started, such as a refresh whose new token is not yet stored. */
export async function settled(ms: number): Promise<void> {
	await Promise.race([Promise.allSettled(queues.values()), sleep(ms, undefined, { ref: false })]);
}

/** Writes text to path through a temporary file renamed over it, readable by the owner only. */
export function writeAtomic(path: string, text: string): void {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	const temporary = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
	try {
		writeFileSync(temporary, text, { mode: 0o600 });
		renameSync(temporary, path);
	} finally {
		rmSync(temporary, { force: true });
	}
}

/** Takes the cross-process lock on file (as the folder `<file>.lock`), waiting for another holder. */
async function acquire(file: string, onCompromised: (error: Error) => void, signal?: AbortSignal): Promise<() => Promise<void>> {
	const deadline = Date.now() + WAIT_MS;
	for (let attempt = 0; ; attempt++) {
		signal?.throwIfAborted();
		try {
			return await lock(file, { realpath: false, stale: STALE_MS, retries: 0, onCompromised });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ELOCKED" || Date.now() >= deadline) {
				throw new Error(`could not lock ${file}: ${(error as Error).message}`);
			}
			const delay = Math.min(10 * 2 ** attempt, 500) * (1 + Math.random());
			await sleep(Math.min(delay, Math.max(1, deadline - Date.now())), undefined, { signal });
		}
	}
}

/** auth.json as a pi-ai CredentialStore. */
export class FileCredentialStore implements CredentialStore {
	readonly path: string;

	constructor(path: string) {
		this.path = resolve(path);
	}

	#load(file = this.path): Stored {
		let text: string;
		try {
			text = readFileSync(file, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
			throw new Error(`could not read ${this.path}: ${(error as Error).message}`);
		}
		let data: unknown;
		try {
			data = JSON.parse(text);
		} catch (error) {
			throw new Error(`could not read ${this.path}: ${(error as Error).message}`);
		}
		if (typeof data !== "object" || data === null || Array.isArray(data)) throw new Error(`could not read ${this.path}: not a JSON object`);
		return data as Stored;
	}

	/** Runs change on the current content under both locks; save writes it, unless the lock was lost meanwhile. */
	async #locked<T>(signal: AbortSignal | undefined, change: (data: Stored, save: () => void) => Promise<T>): Promise<T> {
		signal?.throwIfAborted();
		return serialize(this.path, async () => {
			const file = this.path;
			mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
			let lost: Error | undefined;
			const release = await acquire(file, (error) => (lost = error), signal);
			try {
				const data = this.#load(file);
				return await change(data, () => {
					if (lost) throw new Error(`lost the lock on ${this.path}: ${lost.message}`);
					writeAtomic(file, JSON.stringify(data, null, 2));
				});
			} finally {
				await release().catch(() => {});
			}
		}, signal);
	}

	async read(providerId: string, options?: AuthOperationOptions): Promise<Credential | undefined> {
		options?.signal?.throwIfAborted();
		const credential = this.#load()[providerId];
		return credential && structuredClone(credential);
	}

	async list(options?: AuthOperationOptions): Promise<readonly CredentialInfo[]> {
		options?.signal?.throwIfAborted();
		return Object.entries(this.#load()).map(([providerId, credential]) => ({ providerId, type: credential.type }));
	}

	/** The signal stops only the wait: once fn has given a credential it is stored, as a refreshed token must be. */
	modify(
		providerId: string,
		fn: (current: Credential | undefined) => Promise<Credential | undefined>,
		options?: AuthOperationOptions,
	): Promise<Credential | undefined> {
		return this.#locked(options?.signal, async (data, save) => {
			const current = data[providerId];
			const next = await fn(current && structuredClone(current));
			if (next === undefined) return current && structuredClone(current);
			data[providerId] = next;
			save();
			return structuredClone(next);
		});
	}

	delete(providerId: string, options?: AuthOperationOptions): Promise<void> {
		return this.#locked(options?.signal, async (data, save) => {
			if (!(providerId in data)) return;
			delete data[providerId];
			save();
		});
	}
}
