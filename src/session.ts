// The backend every frontend uses: opens the folder and the record, runs the guide's tasks one at a time, keeps
// what the person is working on, and is the only writer of the record.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { type AuthInteraction, type AuthType, cleanupSessionResources, uuidv7 } from "@earendil-works/pi-ai";
import { type Choice, choose, type Overrides, type Scope, saveModel, saveThinking } from "./choices.ts";
import { type LabelRequest, type Labels, writeLabels } from "./labels.ts";
import { deviceId, limitsOf, readConfig } from "./config.ts";
import { Understanding } from "./graph.ts";
import { createGuide, type Detour, type GuideEvent, type GuideSetup, type Approve, type Judged, type Outcome, type Proposal, TASKS, type Task, type TaskRun } from "./guide.ts";
import { type Outside } from "./guide-tools.ts";
import { NAME } from "./identity.ts";
import { type Capture, Ledger, type LedgerEvent, type NewEvent, refsOf, type Usage } from "./ledger.ts";
import { kindOf, type Media, mediaType, readMedia, refusal } from "./media.ts";
import { type ChatModel, type Runtime, resolveModel, type ThinkingLevel } from "./models.ts";
import { Room } from "./room.ts";
import { type Provider, searchSources } from "./search.ts";
import { locatorId, type Passage } from "./sources.ts";
import { Catalog, type Ref, refKey, uniqueRefs } from "./units.ts";

export interface Workspace {
	/** The person's sources folder. */
	root: string;
	data: string;
	room: Room;
	ledger: Ledger;
	catalog: Catalog;
	understanding: Understanding;
	/** Sources in the folder after syncing. */
	sources: number;
	/** Files skipped while syncing and the take-over of an older record, one line each, for the person. */
	notices: string[];
}

/** The one way a folder is opened: the record, the reading room, the older record taken over, then the understanding. */
export async function openWorkspace(o: { root: string; data: string }): Promise<Workspace> {
	const { root, data } = o;
	const room = new Room(root, data);
	const ledger = new Ledger(data, basename(room.stateDir));
	const synced = room.sync(ledger.sources());
	const notices = synced.skipped.map((problem) => `skipped ${problem}`);
	const catalog = new Catalog(room.dir, () => room.sources());
	if (room.unread.length) {
		const n = room.unread.length;
		notices.push(`${n} ${n === 1 ? "image" : "images"} not read yet: drop ${n === 1 ? "it" : "them"} in source mode`);
	}
	const understanding = Understanding.fromLedger(ledger.events, catalog.aliases(ledger.quotes()));
	ledger.onAdd = (event) => understanding.apply(event);
	return { root, data, room, ledger, catalog, understanding, sources: synced.sources, notices };
}

export interface SessionOptions {
	workspace: Workspace;
	/** The models and sign-ins. */
	runtime: Runtime;
	/** omo's settings folder, explicit: config.json and the device id. */
	configDir: string;
	overrides?: Overrides;
	/** Outside sources at the start; by default config.json's. */
	outside?: boolean;
	search?: Outside["search"];
	guide?: Pick<GuideSetup, "policy">;
	/** Labels written by a model; off, every question keeps its fixed label. On by default. */
	labels?: boolean;
}

export type SessionEvent =
	| { type: "task_start"; task: Task; model: string; thinking: ThinkingLevel }
	| GuideEvent
	| { type: "task_end"; task: Task; outcome: Outcome<unknown>["kind"]; usage: Usage; error?: string }
	/** Every append to the record, from any path. */
	| { type: "recorded"; event: LedgerEvent }
	| { type: "settings"; what: "model" | "thinking" | "outside" };

/**
 * A path to put in front of the person. first: a judged note contradicts it or leaves it out. back: on a detour, the
 * map of a query it is on the way to has it too, so it is also on the way back.
 */
export interface PathItem {
	ref: Ref;
	passage: Passage;
	first: boolean;
	back?: boolean;
}

export interface SearchResult {
	queryId: string;
	run?: TaskRun<Proposal>;
	/** Offered now; empty when the task failed or was cancelled. */
	paths: PathItem[];
	/** Sources the guide brought in from outside for this query. */
	added: { url: string; view: string; provider: Provider }[];
}

/** A judgement as the person can look at it again: their note, what the guide pointed at, and what they reject now. */
export interface JudgementItem {
	id: string;
	at: string;
	note: string;
	supports: Ref[];
	opposes: Ref[];
	missing: Ref[];
	/** Undefined while they have not answered. */
	rejects?: Ref[];
}

export interface NoteResult {
	noteId: string;
	run?: TaskRun<Judged>;
	paths: PathItem[];
}

export interface TranscribeResult {
	/** What was read in each file, in order. Its id goes to note() with the text the person keeps. */
	transcription?: { id: string; texts: string[] };
	run?: TaskRun<string[]>;
}

export interface Session {
	readonly workspace: Workspace;
	/** For /login, /logout and the model selector. */
	readonly runtime: Runtime;
	subscribe(listener: (e: SessionEvent) => void): () => void;
	/** Records the query and maps it. One task at a time: a call while busy rejects. */
	search(query: string): Promise<SearchResult>;
	/**
	 * Records the note and has the guide judge it; approve puts the judgement to the person. Only the passages they keep
	 * count, and those it contradicts or leaves out are then offered first. from: the transcription it was kept from;
	 * about: the passage it was written on, such as one the person says they already know.
	 */
	note(text: string, o: { approve: Approve; from?: { id: string; text: string }; about?: Ref }): Promise<NoteResult>;
	/** The latest note of this folder that has no judgement: written before omo was quit while it was being judged. */
	unchecked(): { id: string; text: string } | undefined;
	/** Has the guide judge a note already in the record, as note does a new one. */
	check(noteId: string, o: { approve: Approve }): Promise<NoteResult>;
	/** The judgements of notes that point into this folder, latest first, each with the person's verdict now. */
	judgements(): JudgementItem[];
	/** Replaces the person's verdict on a judgement: every passage of it counts except these. Returns what is offered now. */
	revise(judgement: string, rejects: Ref[]): PathItem[];
	/**
	 * Has a model read files whole: the person's own notes (photos, screenshots, PDFs, recordings) for them to check,
	 * or pages of a source they study. Each original is kept in the store.
	 */
	transcribe(paths: string[], of?: "note" | "source"): Promise<TranscribeResult>;
	/**
	 * Adds a file as a source: copied into the folder when it is outside it. A PDF or text file is read as the folder
	 * is; an image is read once by the transcribe task, and the person is shown the image itself.
	 */
	addFile(path: string): Promise<{ rel: string; run?: TaskRun<string[]> }>;
	/** Makes an earlier query of this folder current again, with its latest paths. Returns what is offered now. */
	resume(query: string): PathItem[];
	/** Leaves the current detour unfinished and goes back to the query it is a detour of. Returns what is offered now. */
	back(): PathItem[];
	/** How many passages a query of this folder has to read now. */
	left(query: string): number;
	/** Records a query without mapping it, for a note judged under it. */
	recordQuery(text: string): string;
	/** Records a query and a map made without a model, for tests. */
	recordMap(query: string, proposal: Proposal): SearchResult;
	/** The task under way, from its start through any wait to retry. */
	readonly busy: Task | undefined;
	abort(): void;
	/** The paths to show now, recorded as offered. */
	offer(): PathItem[];
	/**
	 * Records the passage as read and returns what is offered after it. A detour left with nothing to read is done:
	 * the query it is a detour of is current again, and its paths are offered. So too after a note and a revision.
	 */
	read(ref: Ref): PathItem[];
	/** Adds a web source the person named. Returns its reading copy. */
	add(url: string): Promise<string>;
	readonly outside: boolean;
	setOutside(on: boolean): void;
	/** The model and level a task would run at now; undefined while no model is usable. */
	choice(task: Task): Choice | undefined;
	setModel(scope: Scope, model: ChatModel): void;
	setThinking(scope: Scope, level: ThinkingLevel): void;
	signIn(providerId: string, type: AuthType, interaction: AuthInteraction): Promise<void>;
	signOut(providerId: string): Promise<void>;
	/**
	 * The labels of a question put to the person, written by the notes model: its title and its rows' words. Empty
	 * when there is no model, labels are off, or none come in time. The same request gives the labels it gave before.
	 */
	labels(request: LabelRequest): Promise<Labels>;
	/** Totals for this process. */
	usage(): Usage;
	dispose(): Promise<void>;
}

const NO_MODEL = "no model: /login";
/** How long labels may take before their question keeps its fixed words. */
const LABEL_WAIT_MS = 8000;
const notSignedIn = ({ provider, id }: ChatModel) => `${provider}/${id}: not signed in to ${provider} (/login)`;
const OVERFLOW = "context full: try a model with a larger context window";
const EMPTY: Proposal = { paths: [], needs: [], restates: [] };
const NO_USAGE: Usage = { calls: 0, input: 0, output: 0, cost: 0 };
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function createSession(options: SessionOptions): Session {
	const { workspace, runtime, configDir } = options;
	const { room, ledger, catalog, understanding } = workspace;
	const listeners = new Set<(e: SessionEvent) => void>();
	const emit = (e: SessionEvent) => {
		for (const listener of listeners) listener(e);
	};
	ledger.onAdd = (event) => {
		understanding.apply(event);
		emit({ type: "recorded", event });
	};

	let overrides: Overrides = { ...options.overrides, models: { ...options.overrides?.models } };
	// A name that cannot be used stops omo here, not at the first task.
	for (const task of TASKS) choose(task, runtime, configDir, overrides);

	const config = readConfig(configDir);
	let outside = options.outside ?? config.outside !== false;
	// A limit that cannot be used stops omo here too.
	const { toolCalls, turns, ...limits } = limitsOf(config);
	/**
	 * The current query's latest map's paths, from the record so the folder opens where it was left, and the passages
	 * the last judged note contradicts or leaves out, offered until read.
	 */
	let targets: Ref[] = ledger.pathsOf(ledger.currentQuery()?.id);
	let first: Ref[] = [];
	let added: SearchResult["added"] = [];
	let busy: Task | undefined;
	let total: Usage = { ...NO_USAGE };

	const sessionId = uuidv7();
	const guide = createGuide({
		room: room.dir,
		streamFn: runtime.streamFn,
		catalog,
		understanding,
		sessionId,
		dated: (path) => room.dated(path),
		limits,
		policy: { ...(toolCalls && { maxToolCalls: toolCalls }), ...(turns && { maxTurns: turns }), ...options.guide?.policy },
	});
	/** A search service's key as /login, the environment or the keychain gives it; none if it cannot be read. */
	const keyOf = (id: string) => runtime.models.getAuth(id).then((a) => a?.auth.apiKey, () => undefined);
	const tools: Outside = {
		search:
			options.search ??
			(async (query, o) => searchSources(query, { ...o, braveKey: await keyOf("brave"), openalexKey: await keyOf("openalex") })),
		add: (url) => room.addWeb(url),
		onAdded: (a) => {
			added.push({ url: a.url, view: a.view, provider: a.provider });
			ledger.add({ kind: "fetched", ...a, source: catalog.sourceOfView(a.view) });
		},
	};

	/** Writes the text of the units an event points at before the event itself. */
	const add = (event: NewEvent) => {
		ledger.noteUnits(catalog, refsOf(event));
		ledger.add(event);
	};

	const here = (ref: Ref) => catalog.locate(ref) !== undefined;
	/** What a query's latest map offers now, without the passages a note put first. */
	const fringeOf = (query: string | undefined, paths: Ref[]) => understanding.fringe(paths, undefined, { current: query, available: here });
	/** Passages on the maps of the queries a detour is on the way to. */
	const onWayBack = (query: string | undefined): Set<string> => {
		const keys = new Set<string>();
		for (const q of ledger.trail(query).slice(0, -1)) {
			const mapped = ledger.mapOf(q.id);
			if (mapped) for (const ref of [...mapped.paths, ...mapped.needs.flatMap((n) => [n.passage, n.needs])]) keys.add(refKey(ref));
		}
		return keys;
	};
	/** The paths to show now, without recording them. */
	const pending = (): PathItem[] => {
		const current = ledger.currentQuery()?.id;
		const isFirst = new Set(first.map(refKey));
		const back = onWayBack(current);
		return uniqueRefs([...first, ...fringeOf(current, targets)]).flatMap((ref) => {
			const passage = catalog.passage(ref);
			return passage ? [{ ref, passage, first: isFirst.has(refKey(ref)), ...(back.has(refKey(ref)) && { back: true }) }] : [];
		});
	};
	const offer = (): PathItem[] => {
		const items = pending();
		ledger.add({ kind: "offered", paths: items.map((p) => p.ref) });
		return items;
	};
	/** Makes a query current again with its latest paths. */
	const takeUp = (query: { id: string; text: string }) => {
		recordQuery(query.text);
		targets = ledger.pathsOf(query.id);
		first = [];
	};
	/** Closes every detour left with nothing to read, back to the query it is a detour of, then offers. */
	const settle = (): PathItem[] => {
		for (;;) {
			const parent = ledger.query(ledger.currentQuery()?.parent);
			if (!parent || pending().length) break;
			takeUp(parent);
		}
		return offer();
	};

	/** Has the guide judge a note in the record and puts its judgement to the person. */
	const judgeNote = (noteId: string, text: string, about: Ref | undefined, approve: Approve): Promise<NoteResult> => {
		const asked = ledger.currentQuery();
		const way = ledger.query(asked?.parent);
		const on = about && catalog.locate(about);
		return runTask("judge", (chosen) => guide.judge({ ...common(chosen), note: text, query: asked?.text, ...(way && { on: way.text }), about: on ? locatorId(on) : undefined, approve }, emit), (run) => {
			if (!ran(run.outcome)) return { noteId, run, paths: [] };
			const judged = run.outcome.kind === "done" ? run.outcome.value : undefined;
			first = [];
			if (judged) {
				const { rejects, ...judgement } = judged;
				const id = uuidv7();
				add({ kind: "judged", id, note: noteId, ...judgement, query: asked?.id, usage: run.usage, model: run.model, thinking: run.thinking });
				if (rejects) {
					ledger.add({ kind: "verdict", judgement: id, rejects });
					const rejected = new Set(rejects.map(refKey));
					first = uniqueRefs([...judgement.opposes, ...judgement.missing]).filter((ref) => !rejected.has(refKey(ref)));
				}
			}
			return { noteId, run, paths: settle() };
		});
	};

	const choice = (task: Task) => choose(task, runtime, configDir, overrides);

	const written = new Map<string, Promise<Labels>>();
	/** Labels run beside a task, not as one: a judgement waits on the person while its labels are written. */
	const labels = (request: LabelRequest): Promise<Labels> => {
		if (options.labels === false) return Promise.resolve({});
		const key = JSON.stringify(request);
		const known = written.get(key);
		if (known) return known;
		const writing = (async (): Promise<Labels> => {
			const chosen = choice("judge");
			if (!chosen || !runtime.status(chosen.model.provider)) return {};
			try {
				const { labels, usage } = await writeLabels(
					(model, context, o) => runtime.models.completeSimple(model, context, o),
					chosen.model,
					request,
					AbortSignal.timeout(LABEL_WAIT_MS),
				);
				total = { calls: total.calls + 1, input: total.input + usage.input, output: total.output + usage.output, cost: total.cost + usage.cost };
				return labels;
			} catch {
				return {};
			}
		})();
		written.set(key, writing);
		return writing;
	};

	/** Keeps the original of one of the person's files in the store, named by its content, with what was read in it. */
	const keep = (m: Media, text: string): Capture => {
		const stored = join("captures", `${createHash("sha256").update(m.original).digest("hex")}${extname(m.name).toLowerCase()}`);
		mkdirSync(join(workspace.data, "captures"), { recursive: true, mode: 0o700 });
		writeFileSync(join(workspace.data, stored), m.original, { mode: 0o600 });
		return { stored, name: m.name, mimeType: mediaType(m.name) ?? m.block.mimeType, bytes: m.original.length, text };
	};

	/**
	 * Runs one task on the guide with the model chosen for it now. A failure is recorded; a cancel is not. Errors
	 * other than the guide's own outcomes, such as a model name that no longer resolves, are failures too.
	 * record writes the task's own events before task_end, so task_end comes last for every outcome.
	 */
	async function runTask<T, R>(task: Task, work: (choice: Choice) => Promise<TaskRun<T>>, record: (run: TaskRun<T>) => R): Promise<R> {
		if (busy) throw new Error("the guide is working");
		busy = task;
		const failed = (error: string): TaskRun<T> => ({ outcome: { kind: "failed", error, provider: false, overflow: false }, tools: [], usage: { ...NO_USAGE }, model: "", thinking: "off" });
		let run: TaskRun<T>;
		try {
			const chosen = choice(task);
			if (!chosen) run = failed(NO_MODEL);
			else if (!runtime.status(chosen.model.provider)) run = failed(notSignedIn(chosen.model));
			else {
				emit({ type: "task_start", task, model: `${chosen.model.provider}/${chosen.model.id}`, thinking: chosen.thinking });
				run = await work(chosen);
			}
		} catch (error) {
			run = failed(message(error));
		} finally {
			busy = undefined;
		}
		const { usage } = run;
		total = { calls: total.calls + usage.calls, input: total.input + usage.input, output: total.output + usage.output, cost: total.cost + usage.cost };
		const { outcome } = run;
		if (outcome.kind === "failed") {
			if (outcome.overflow) outcome.error = OVERFLOW;
			ledger.add({ kind: "failed", task, error: outcome.error, provider: outcome.provider, usage, ...(run.model && { model: run.model, thinking: run.thinking }) });
		}
		const result = record(run);
		emit({ type: "task_end", task, outcome: outcome.kind, usage, ...(outcome.kind === "failed" && { error: outcome.error }) });
		return result;
	}

	const ran = (outcome: Outcome<unknown>) => outcome.kind === "done" || outcome.kind === "none";
	const recordQuery = (text: string) => ledger.recordQuery(text);
	/**
	 * Records what the person typed as the query now. New words typed while the current query still has passages to
	 * read are a detour of it; words typed before are the query they were, wherever it sits.
	 */
	const enter = (text: string): string => {
		const current = ledger.currentQuery();
		const parent = !ledger.queryNamed(text) && current && pending().length ? current.id : undefined;
		const id = ledger.recordQuery(text, parent);
		targets = ledger.pathsOf(id);
		first = [];
		return id;
	};
	/** How a detour is told to the guide; nothing for a query that is not one. */
	const detourOf = (query: string): Detour | undefined => {
		const way = ledger.trail(query).slice(0, -1).reverse();
		if (!way.length) return undefined;
		const read = ledger.events.findLast((e) => e.kind === "read" && e.query === way[0].id);
		const loc = read?.kind === "read" ? catalog.locate(read.path) : undefined;
		return { to: way.map((q) => q.text), ...(loc && { after: locatorId(loc) }) };
	};
	const common = (chosen: Choice) => ({
		model: chosen.model,
		thinking: chosen.thinking,
		record: ledger.forGuide(catalog, understanding),
		queryId: ledger.currentQuery()?.id,
		outside: outside ? tools : undefined,
	});

	/** After the person picks for a scope, this run's names stop applying to it. keep: what stays of a name. */
	const release = (scope: Scope, keep: (name: string) => string | undefined) => {
		const models: Overrides["models"] = {};
		for (const task of TASKS) {
			const name = overrides.models?.[task] ?? overrides.model;
			const kept = name && (scope === "all" || scope === task ? keep(name) : name);
			if (kept) models[task] = kept;
		}
		overrides = { maxOutputTokens: overrides.maxOutputTokens, models };
	};

	async function transcribe(paths: string[], of: "note" | "source" = "note"): Promise<TranscribeResult> {
		if (busy) throw new Error("the guide is working");
		const id = uuidv7();
		let media: Media[] = [];
		return runTask(
			"transcribe",
			async (chosen) => {
				media = await Promise.all(paths.map(readMedia));
				for (const m of media) {
					const refused = refusal(chosen.model, m.block.mimeType);
					if (refused) throw new Error(refused);
				}
				const queryId = ledger.currentQuery()?.id;
				return guide.transcribe({ model: chosen.model, thinking: chosen.thinking, queryId, media: media.map((m) => m.block), of }, emit);
			},
			(run) => {
				if (run.outcome.kind !== "done") return { run };
				const texts = run.outcome.value;
				const files = media.map((m, i) => keep(m, texts[i]));
				ledger.add({ kind: "transcribed", id, of, files, usage: run.usage, model: run.model, thinking: run.thinking });
				return { run, transcription: { id, texts } };
			},
		);
	}

	return {
		workspace,
		runtime,
		labels,
		subscribe(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		async search(query) {
			if (busy) throw new Error("the guide is working");
			const text = query.trim();
			if (!text) throw new Error("nothing to search for");
			const queryId = enter(text);
			added = [];
			const detour = detourOf(queryId);
			return runTask("map", (chosen) => guide.map({ ...common(chosen), query: text, queryId, ...(detour && { detour }) }, emit), (run) => {
				// A detour that found nothing, or failed, goes back to the query it is a detour of.
				if (!ran(run.outcome)) return { queryId, run, paths: detour ? settle() : [], added: [...added] };
				const proposal = run.outcome.kind === "done" ? run.outcome.value : EMPTY;
				add({ kind: "mapped", query: queryId, paths: proposal.paths, needs: proposal.needs, restates: proposal.restates, usage: run.usage, model: run.model, thinking: run.thinking });
				targets = proposal.paths;
				return { queryId, run, paths: settle(), added: [...added] };
			});
		},
		async note(text, { approve, from, about }) {
			if (busy) throw new Error("the guide is working");
			if (about) ledger.noteUnits(catalog, [about]);
			return judgeNote(ledger.recordNote(text, from, about), text, about, approve);
		},
		unchecked() {
			const judged = new Set(ledger.events.flatMap((e) => (e.kind === "judged" ? [e.note] : [])));
			const here = new Set(ledger.history().map((v) => v.query.id));
			const last = ledger.events.findLast((e) => e.kind === "note" && e.query !== undefined && here.has(e.query));
			return last?.kind === "note" && !judged.has(last.id) ? { id: last.id, text: last.text } : undefined;
		},
		async check(noteId, { approve }) {
			if (busy) throw new Error("the guide is working");
			const note = ledger.events.find((e) => e.kind === "note" && e.id === noteId);
			if (note?.kind !== "note") throw new Error("no such note");
			return judgeNote(noteId, note.text, note.about, approve);
		},
		resume(query) {
			if (busy) throw new Error("the guide is working");
			const asked = ledger.events.findLast((e) => e.kind === "query" && e.id === query);
			if (asked?.kind !== "query") throw new Error("no such query");
			takeUp(asked);
			return offer();
		},
		back() {
			if (busy) throw new Error("the guide is working");
			const parent = ledger.query(ledger.currentQuery()?.parent);
			if (!parent) throw new Error("not on a detour");
			takeUp(parent);
			return offer();
		},
		left: (query) => fringeOf(query, ledger.pathsOf(query)).length,
		judgements() {
			const notes = new Map(ledger.events.flatMap((e) => (e.kind === "note" ? [[e.id, e.text] as const] : [])));
			return ledger.events
				.flatMap((e): JudgementItem[] => {
					if (e.kind !== "judged" || ![...e.supports, ...e.opposes, ...e.missing].some((ref) => catalog.locate(ref))) return [];
					return [{ id: e.id, at: e.at, note: notes.get(e.note) ?? "", supports: e.supports, opposes: e.opposes, missing: e.missing, rejects: ledger.verdictOf(e.id)?.rejects }];
				})
				.reverse();
		},
		revise(judgement, rejects) {
			if (!ledger.events.some((e) => e.kind === "judged" && e.id === judgement)) throw new Error("no such judgement");
			ledger.add({ kind: "verdict", judgement, rejects });
			const rejected = new Set(rejects.map(refKey));
			first = first.filter((ref) => !rejected.has(refKey(ref)));
			return settle();
		},
		transcribe,
		async addFile(path) {
			if (busy) throw new Error("the guide is working");
			const type = mediaType(path);
			if (type && kindOf(type) === "audio") throw new Error(`${basename(path)}: recordings go in note mode`);
			const rel = room.addFile(path);
			const file = join(workspace.root, rel);
			let run: TaskRun<string[]> | undefined;
			if (type && kindOf(type) === "image" && room.reading(readFileSync(file)) === undefined) {
				const read = await transcribe([file], "source");
				run = read.run;
				if (!read.transcription) return { rel, run };
				room.saveReading(readFileSync(file), read.transcription.texts[0]);
			}
			const synced = room.sync(ledger.sources());
			const problem = synced.skipped.find((line) => line.startsWith(`${rel}:`));
			if (problem) throw new Error(problem);
			return { rel, run };
		},
		recordQuery,
		recordMap(query, proposal) {
			const queryId = enter(query);
			add({ kind: "mapped", query: queryId, paths: proposal.paths, needs: proposal.needs, restates: proposal.restates });
			targets = proposal.paths;
			return { queryId, paths: settle(), added: [] };
		},
		get busy() {
			return busy;
		},
		abort() {
			guide.abort();
		},
		offer,
		read(ref) {
			const passage = catalog.passage(ref);
			if (!passage) throw new Error("that passage is no longer in this folder");
			ledger.noteUnits(catalog, [ref]);
			ledger.recordRead(ref);
			first = first.filter((r) => refKey(r) !== refKey(ref));
			return settle();
		},
		async add(url) {
			const view = await room.addWeb(url);
			ledger.add({ kind: "fetched", url, view, query: "", provider: "person", source: catalog.sourceOfView(view) });
			return view;
		},
		get outside() {
			return outside;
		},
		setOutside(on) {
			outside = on;
			emit({ type: "settings", what: "outside" });
		},
		choice(task) {
			try {
				return choice(task);
			} catch {
				return undefined;
			}
		},
		setModel(scope, model) {
			saveModel(scope, model, configDir);
			release(scope, () => undefined);
			emit({ type: "settings", what: "model" });
		},
		setThinking(scope, level) {
			saveThinking(scope, level, configDir);
			// A level named after a model's name would win over the one just picked, so only the model is kept.
			release(scope, (name) => {
				const { model } = resolveModel(name, runtime);
				return `${model.provider}/${model.id}`;
			});
			emit({ type: "settings", what: "thinking" });
		},
		async signIn(providerId, type, interaction) {
			await runtime.login(providerId, type, interaction, { getDeviceId: () => deviceId(configDir), agentName: NAME });
			emit({ type: "settings", what: "model" });
		},
		async signOut(providerId) {
			await runtime.logout(providerId, { signal: AbortSignal.timeout(15_000) });
			emit({ type: "settings", what: "model" });
		},
		usage: () => ({ ...total }),
		async dispose() {
			guide.abort();
			cleanupSessionResources(sessionId);
		},
	};
}
