// The guide's own tools beyond reading files: searching the map, the tools that end a task, and searching and
// adding sources from outside the folder. A finish tool's result is its `details`.
import type { AgentTool } from "@earendil-works/pi-agent-core";
import MiniSearch from "minisearch";
import { type Static, Type } from "typebox";
import type { Limits } from "./config.ts";
import { type Need, needsAgree, type Restate, restatesAgree, type Understanding } from "./graph.ts";
import type { Candidate, Provider as SearchProvider, SearchOptions } from "./search.ts";
import { type Locator, LocatorError, locatorId } from "./sources.ts";
import { defineTool } from "./tools.ts";
import { type Catalog, type Ref, refKey, uniqueRefs } from "./units.ts";

/** The tool that ends each task. */
export const FINISH = { map: "offer_paths", judge: "judge_claim", transcribe: "give_transcript" } as const;
export const MAP_TOOL = "search_map";
export const SEARCH_TOOL = "search_outside";
export const ADD_TOOL = "add_outside";
export const READER_TOOL = "assume_reader";
/** Most passages in each list of a judgement. */
export const MAX_JUDGED = 8;
/** Most hits search_map returns when the guide does not say. */
export const MAP_HITS = 10;

const Pointer = Type.Object({
	file: Type.String({ description: "Path relative to the sources folder" }),
	start_line: Type.Integer({ minimum: 1 }),
	end_line: Type.Integer({ minimum: 1 }),
});
export type Pointer = Static<typeof Pointer>;

/** The guide's proposal, widened to whole units. */
export interface Proposal {
	paths: Ref[];
	needs: Need[];
	restates: Restate[];
}

/** The guide's proposed judgement of a note. Pointers only. */
export interface Judgement {
	supports: Ref[];
	opposes: Ref[];
	missing: Ref[];
}

/** What the guide takes the person to know and to lack, each with its evidence. Its own words: never kept or shown. */
export interface Reader {
	knows: { what: string; evidence: string }[];
	lacks: { what: string; evidence: string }[];
}

/**
 * What one task's tools share, made fresh for each task: the query it is under, the links search_map showed, the
 * guide's assumptions about the reader, and whether offer_paths has shown it what the person would see first.
 */
export interface Turn {
	current?: string;
	shown: Set<Need | Restate>;
	reader?: Reader;
	previewed?: boolean;
	/** Outside sources are on for this task. */
	outside?: boolean;
}

/** How much of each passage the first-screen preview quotes. */
const PREVIEW_QUOTE = 160;

/**
 * The guide's assumptions about what the person knows, which offer_paths checks the first screen against.
 *
 * Its lists of objects are where models write broken arguments: Claude would start the JSON of `knows` and fall into
 * its own markup inside it (`{"knows": \n<parameter name="what">...`), which no parser takes. Where the model can, its
 * arguments are sampled against the schema (strict tool use), so they always parse and match it.
 */
export function assumeReaderTool(turn: Turn) {
	const item = Type.Object({
		what: Type.String({ minLength: 1, description: "A term, quantity, method or result of the field" }),
		evidence: Type.String({
			minLength: 1,
			description: "What shows it: their record, or the words they use and how; or \"assumed\" where nothing does",
		}),
	});
	return defineTool({
		name: READER_TOOL,
		label: READER_TOOL,
		description: "Say what you take the person to know and to lack for what they are after, each with its evidence. Required before offer_paths.",
		parameters: Type.Object({ knows: Type.Array(item), lacks: Type.Array(item) }),
		constrainedSampling: { type: "json_schema", strict: "prefer" },
		async execute(_id, params) {
			turn.reader = params;
			return { content: [{ type: "text", text: "Recorded." }], details: undefined };
		},
	});
}

export interface Outside {
	/** The guide writes the query; the program never passes the person's query here. searchSources fits. */
	search(query: string, options: Pick<SearchOptions, "languages" | "onError">): Promise<Candidate[]>;
	/** Fetches the address into the reading room and returns the reading copy's path in the room. */
	add(url: string): Promise<string>;
	onAdded(added: { url: string; view: string; query: string; provider: SearchProvider }): void;
}

/**
 * Checks pointers against the room and widens each to the whole blocks it stands for. Collects a message for each
 * one that is not real source text.
 */
function resolver(catalog: Catalog) {
	const problems: string[] = [];
	const resolve = (p: Pointer): { ref: Ref; loc: Locator } | undefined => {
		const snapped = catalog.snap({ file: p.file, startLine: p.start_line, endLine: p.end_line });
		if (snapped instanceof LocatorError) {
			problems.push(snapped.message);
			return undefined;
		}
		return snapped;
	};
	return { resolve, problems };
}

/** maxItems where a limit is set; none otherwise. */
const most = (limit: number | undefined) => (limit === undefined ? {} : { maxItems: limit });

export function offerPathsTool(catalog: Catalog, understanding: Understanding, turn: Turn, limits: Pick<Limits, "passages" | "needs"> = {}) {
	return defineTool({
		name: FINISH.map,
		label: FINISH.map,
		description:
			"Give the passages that bear on the query and, for each, the passages it needs first and those that state the same idea. This ends your turn.",
		parameters: Type.Object({
			paths: Type.Array(
				Type.Object({
					...Pointer.properties,
					needs: Type.Optional(Type.Array(Pointer, most(limits.needs))),
					restates: Type.Optional(
						Type.Array(Pointer, {
							description: "Passages that state what this passage states, not only its topic, among search_map's hits and what you read",
						}),
					),
				}),
				most(limits.passages),
			),
		}),
		async execute(_id, params) {
			if (!turn.reader) throw new Error(`Call ${READER_TOOL} first.`);
			const { resolve, problems } = resolver(catalog);
			const resolved = new Map<string, { ref: Ref; loc: Locator }>();
			const keep = (p: Pointer, into = resolved) => {
				const snapped = resolve(p);
				if (snapped) into.set(refKey(snapped.ref), snapped);
				return snapped?.ref;
			};
			// Restating passages are linked, not offered for this query, so they are kept apart from the paths.
			const others = new Map<string, { ref: Ref; loc: Locator }>();
			const needs: Need[] = [];
			const restates: Restate[] = [];
			// Seen when search_map showed a link agreeing with it, so a copy over a slightly different span counts too.
			const shownNeeds = [...turn.shown].filter((l): l is Need => "needs" in l);
			const shownRestates = [...turn.shown].filter((l): l is Restate => "same" in l);
			const seen = (shown: boolean) => (shown ? { seen: true as const } : {});
			for (const p of params.paths) {
				const passage = keep(p);
				for (const n of p.needs ?? []) {
					const prerequisite = keep(n);
					// Widened to whole blocks, two pointers can become one passage, which needs nothing of itself.
					if (passage && prerequisite && refKey(passage) !== refKey(prerequisite)) {
						const need = { passage, needs: prerequisite };
						needs.push({ ...need, ...seen(shownNeeds.some((s) => needsAgree(s, need))) });
					}
				}
				for (const r of p.restates ?? []) {
					const same = keep(r, others);
					if (passage && same && refKey(passage) !== refKey(same)) {
						restates.push({ passage, same, ...seen(shownRestates.some((s) => restatesAgree(s, { passage, same }))) });
					}
				}
			}
			const named = (ref: Ref) => locatorId((resolved.get(refKey(ref)) ?? others.get(refKey(ref)))!.loc);
			if (problems.length === 0) {
				const refused = understanding.check({ needs, restates });
				for (const need of refused.needs) problems.push(`${named(need.passage)} cannot need ${named(need.needs)}: that would make a circle`);
				for (const r of refused.restates) {
					problems.push(`${named(r.passage)} cannot restate ${named(r.same)}: they share lines, or one already needs the other`);
				}
			}
			if (problems.length) throw new Error(`Fix these and call offer_paths again:\n${problems.join("\n")}`);
			const details: Proposal = { paths: [...resolved.values()].map((p) => p.ref), needs, restates };
			if (!turn.previewed && details.paths.length) {
				// Once per task, before it counts: what the person would see first, against what the guide assumed.
				turn.previewed = true;
				const waiting = new Set(needs.map((n) => refKey(n.passage)));
				const first = uniqueRefs([...details.paths, ...needs.map((n) => n.needs)]).filter(
					(ref) => !waiting.has(refKey(ref)) && !understanding.covered(ref),
				);
				const quote = (ref: Ref) => {
					const text = catalog.passage(ref)?.text.replace(/\s+/g, " ").trim() ?? "";
					return `- ${named(ref)}: "${text.length > PREVIEW_QUOTE ? `${text.slice(0, PREVIEW_QUOTE)}...` : text}"`;
				};
				const lacks = turn.reader?.lacks.map((l) => l.what).join("; ") || "nothing";
				const text = [
					"Not recorded yet. These passages need nothing in your map, so the person would see them first, as they are:",
					...first.map(quote),
					`You assumed they lack: ${lacks}.`,
					`Check each against that: where one uses what they lack and does not teach it, give it needs on a passage that does, from the folder${turn.outside ? " or one you add" : ""}, and check that passage the same way. Then call offer_paths again with the final map, the same one if nothing changes; that call is recorded.`,
				].join("\n");
				return { content: [{ type: "text", text }], details: undefined };
			}
			return { content: [{ type: "text", text: "Recorded." }], details, terminate: true };
		},
	});
}

/** Lowercase, without accents, so a query typed without diacritics still matches. */
const foldTerm = (term: string) => term.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();

/**
 * Looks up what was mapped for this person before: passages in this folder that match the guide's words, with
 * their state, what they need and what restates them. The index is built afresh at each call, so it is never stale.
 * Links shown are noted in the turn, so offer_paths can mark a link agreeing with one of them as seen.
 */
export function searchMapTool(catalog: Catalog, understanding: Understanding, turn: Turn) {
	return defineTool({
		name: MAP_TOOL,
		label: MAP_TOOL,
		description:
			"Search the passages already mapped for this person in this folder: their text, their state, what each needs, and what restates it. One JSON line per passage.",
		parameters: Type.Object({
			query: Type.String({ minLength: 1, description: "Your own words for the terms or step" }),
			limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20, description: `Most passages to return, ${MAP_HITS} by default` })),
		}),
		async execute(_id, params) {
			const passages = understanding.passages().flatMap((ref) => {
				const passage = catalog.passage(ref);
				return passage ? [{ ref, passage, links: understanding.linksOf(ref) }] : [];
			});
			const index = new MiniSearch({ fields: ["text", "queries"], processTerm: foldTerm });
			index.addAll(passages.map((p, id) => ({ id, text: p.passage.text, queries: p.links.queries.join("\n") })));
			const hits = index.search(params.query, { boost: { text: 2 }, prefix: true, fuzzy: 0.2 }).slice(0, params.limit ?? MAP_HITS);
			const lines = hits.map((hit) => {
				const { ref, passage, links } = passages[hit.id as number];
				let elsewhere = 0;
				const shown = (others: { ref: Ref; agreement: number }[], link: (other: Ref) => Need | Restate) =>
					others.flatMap((other) => {
						const loc = catalog.locate(other.ref);
						if (!loc) {
							elsewhere++;
							return [];
						}
						turn.shown.add(link(other.ref));
						return [{ file: loc.file, start_line: loc.startLine, end_line: loc.endLine, agreement: other.agreement }];
					});
				return JSON.stringify({
					file: passage.file,
					start_line: passage.startLine,
					end_line: passage.endLine,
					text: passage.text,
					state: understanding.state(ref, undefined, turn.current),
					queries: links.queries.length,
					needs: shown(links.needs, (other) => ({ passage: ref, needs: other })),
					restates: shown(links.restates, (other) => ({ passage: ref, same: other })),
					elsewhere,
				});
			});
			const text = lines.length ? lines.join("\n") : passages.length ? "No mapped passage matches." : "Nothing is mapped in this folder yet.";
			return { content: [{ type: "text", text }], details: undefined };
		},
	});
}

export function judgeClaimTool(catalog: Catalog) {
	const list = (description: string) => Type.Array(Pointer, { maxItems: MAX_JUDGED, description });
	return defineTool({
		name: FINISH.judge,
		label: FINISH.judge,
		description: "Judge the person's note by pointing at passages. This ends your turn.",
		parameters: Type.Object({
			supports: list("Passages that state what the note states"),
			contradicts: list("Passages that state something the note gets wrong"),
			missing: list("Passages covering a needed step the note leaves out"),
		}),
		async execute(_id, params) {
			const { resolve, problems } = resolver(catalog);
			// The list each block is in: a judgement acts on blocks, so one block cannot be in two lists.
			const listOf = new Map<string, string>();
			const take = (list: string, pointers: Pointer[]): Ref[] => {
				const refs: Ref[] = [];
				for (const p of pointers) {
					const snapped = resolve(p);
					if (!snapped) continue;
					if (snapped.ref.some((unit) => (listOf.get(unit) ?? list) !== list)) problems.push(`${locatorId(snapped.loc)} is in more than one list`);
					for (const unit of snapped.ref) listOf.set(unit, list);
					refs.push(snapped.ref);
				}
				return uniqueRefs(refs);
			};
			const details: Judgement = {
				supports: take("supports", params.supports),
				opposes: take("contradicts", params.contradicts),
				missing: take("missing", params.missing),
			};
			if (problems.length) throw new Error(`Fix these and call judge_claim again:\n${problems.join("\n")}`);
			return { content: [{ type: "text", text: "Recorded." }], details, terminate: true };
		},
	});
}

/** Ends a transcription with the text in each file, in the order the files were given. */
export function giveTranscriptTool(files: number) {
	return defineTool({
		name: FINISH.transcribe,
		label: FINISH.transcribe,
		description: "Give the transcript of the files, one per file in the order given. This ends your turn.",
		parameters: Type.Object({
			transcripts: Type.Array(Type.String({ description: "Everything written or said in one file, verbatim, in reading order" })),
		}),
		async execute(_id, params) {
			if (params.transcripts.length !== files) throw new Error(`Give exactly ${files} transcripts, one per file in the order given.`);
			return { content: [{ type: "text", text: "Recorded." }], details: params.transcripts, terminate: true };
		},
	});
}

/** Tools to search outside the folder and add a result to it. Only an address one of this task's searches returned can be added. */
/** added: most sources one task may add; none when unset. */
export function outsideTools(outside: Outside, added?: number): AgentTool[] {
	let adds = 0;
	const found = new Map<string, { query: string; provider: SearchProvider }>();
	const search = defineTool({
		name: SEARCH_TOOL,
		label: SEARCH_TOOL,
		description: "Search for papers and pages outside the folder. Returns candidates; nothing is added yet.",
		parameters: Type.Object({
			query: Type.String({ minLength: 1, description: "Your own query for the one step the sources lack" }),
			languages: Type.Optional(
				Type.Array(Type.String({ minLength: 2, maxLength: 3 }), {
					maxItems: 4,
					description: "Language codes for encyclopedia articles, in order, e.g. [\"de\", \"en\"]",
				}),
			),
		}),
		async execute(_id, params) {
			// So the guide can tell "nothing found" from "a provider is down". Only the hidden model sees this.
			const failed: string[] = [];
			const candidates = await outside.search(params.query, {
				languages: params.languages,
				onError: (provider, error) => failed.push(`${provider} failed: ${error.message}`),
			});
			for (const c of candidates) found.set(c.url, { query: params.query, provider: c.provider });
			const text = [...(candidates.length ? candidates.map((c) => JSON.stringify(c)) : ["No candidates found."]), ...failed].join("\n");
			return { content: [{ type: "text", text }], details: undefined };
		},
	});

	const add = defineTool({
		name: ADD_TOOL,
		label: ADD_TOOL,
		description: `Add a candidate returned by ${SEARCH_TOOL} to the folder. Returns the path of its reading copy.`,
		parameters: Type.Object({ url: Type.String({ minLength: 1 }) }),
		async execute(_id, params) {
			const from = found.get(params.url);
			if (from === undefined) throw new Error(`${params.url} was not returned by ${SEARCH_TOOL}.`);
			if (added !== undefined && adds >= added) throw new Error(`The person allows ${added} added source${added === 1 ? "" : "s"} per task; no more.`);
			const view = await outside.add(params.url);
			adds++;
			outside.onAdded({ url: params.url, view, ...from });
			const pages = view.toLowerCase().endsWith(".pdf") ? " It is a folder with one text file per page." : "";
			return { content: [{ type: "text", text: `Added. Reading copy: ${view}.${pages}` }], details: undefined };
		},
	});

	return [search, add];
}
