// The hidden guide: runs one task, mapping a query, judging a note or transcribing the person's own files, on a
// fresh agent whose only way to reach the person is its finishing tool: pointers at source lines, or a transcript of
// what the person wrote or said, which they check before it is kept. Its text output is never read by this program.
import { setTimeout as sleep } from "node:timers/promises";
import { Agent, type AgentMessage, type AgentTool, type StreamFn } from "@earendil-works/pi-agent-core";
import { type AssistantMessage, type ImageContent, isContextOverflow, isRetryableAssistantError, type RetryPolicy, retryDelayMs } from "@earendil-works/pi-ai";
import type { Limits } from "./config.ts";
import type { Understanding } from "./graph.ts";
import {
	ADD_TOOL,
	assumeReaderTool,
	FINISH,
	giveTranscriptTool,
	type Judgement,
	judgeClaimTool,
	MAP_TOOL,
	offerPathsTool,
	type Outside,
	outsideTools,
	type Proposal,
	READER_TOOL,
	SEARCH_TOOL,
	searchMapTool,
	type Turn,
} from "./guide-tools.ts";
import { IDENTITY } from "./identity.ts";
import type { Usage } from "./ledger.ts";
import { mediaPayload } from "./media.ts";
import type { ChatModel, ThinkingLevel } from "./models.ts";
import { lineSpan, MAX_PASSAGE_LINES } from "./sources.ts";
import { type Dated, fileTools } from "./tools.ts";
import type { Catalog, Ref } from "./units.ts";

export type { Judgement, Proposal } from "./guide-tools.ts";

/** The guide's tasks. Each ends with its own tool. */
export type Task = keyof typeof FINISH;
export const TASKS = Object.keys(FINISH) as Task[];

export const SYSTEM_PROMPT = `You are the hidden guide inside on-my-own. The person never sees anything you write.
The only thing that reaches them is source text you point at with offer_paths or judge_claim; the program prints
those lines verbatim.

The person wants to understand something by reading real sources and reasoning for themselves.
Your job is to map where the answer lies and what it rests on, not to explain.

How the program uses your map:
- The person sees a list of passages and reads one at a time. A passage is on the list once every passage in its
  "needs" is one they understand or have walked through; a passage with no "needs" is on it at once. Reading a
  passage puts on the list the passages that were waiting for it.
- So a passage you give no "needs" is your claim that this person can follow it now, as they are. If they cannot,
  they are stuck on it: nothing but source text is ever in front of them.

What you know about the person:
- Only what they typed and their record: what they searched for, their notes in their own words, the passages
  they understand (shown in a note whose judgement they accepted, in this folder or outside it), those they walked
  through by reading, those that faded or that a note of theirs contradicted. Anything else is your assumption;
  where their words and record say little, assume little.
- The folder's sources were written for their own readers, not for this person. A passage that comes early in its
  source is not, for that, one this person can follow.

What you can do:
- Look through the folder with the tools you are given. It holds reading copies of the person's sources.
  A PDF appears as a folder named after it with one text file per page (p0001.txt, p0002.txt, ...).
  Web pages are under _web/.
- Text taken from PDFs can garble formulas and tables. The person is shown the real page, so point at those
  lines anyway.
- Pointers are widened to whole blocks: paragraphs, list items, code or formula blocks, PDF text blocks.
- When outside sources are on for a turn, you can also find and add sources; that turn says how.

When you are given what the person typed:
- It is what they want to get to, in their words: a question, a topic, a term, where to begin, a week, lecture or
  chapter to catch up on, or anything else. Work out what they are after from those words, their record and the
  folder, then map the real passages that lead there from what they understand.
- Before choosing passages, call ${MAP_TOOL} with your own words for its key terms and steps. It returns passages
  of this folder already mapped for this person, what each needs, where they stand with it, and passages that
  restate it. Where one fits, point at exactly its lines and list its needs again if they still apply; add needs
  only where they are missing.
- Read the passages and notes in their record that bear on it. Then, before reading the sources for it, call
  ${READER_TOOL}: what you take them to know and to lack for what they are after, each with its evidence. Evidence
  is their record, and the words they use, in what they typed and in their notes: which terms of the field they
  use, and how. Their grammar, spelling and style are not evidence of what they know. Where nothing shows it, say
  "assumed", and assume little.
- When their words point at the folder's layout or at time, look at how the sources are laid out: names and
  numbering, a course plan or syllabus, tables of contents, dates in names or text. ls gives the date each source
  was last changed (a web page: when it was fetched); today's date comes with what they typed.
- Name the passages that lead to what they are after, in the order the sources teach them. Each is
  one step: a passage of its own, usually one paragraph and never a stretch of several, at most
  ${MAX_PASSAGE_LINES} lines. Course logistics (dates, grading, rooms), tables of contents and outlines are not steps.
- For each passage, list in "needs" the passages a reader must have understood first to follow it: where a term,
  quantity, method or result it uses is defined or derived. Every passage named in "needs" may itself be listed
  with its own "needs". Name in "needs" the passages of this folder the person understands or walked through that
  a passage builds on, wherever that connection really exists in the text.
- Your first call to offer_paths is not recorded: it shows you the passages the person would see first, beside
  what you assumed they lack. Check each: where one uses what they lack and does not teach it, give it needs on a
  passage that does, from the folder or, when outside sources are on, one you add; then check that passage the
  same way. Then call offer_paths again with the final map.
- After choosing passages, compare each with the ${MAP_TOOL} hits and the passages you read. In its "restates",
  list those that state what it states, in another source or elsewhere in the same source. Only the same idea,
  not the same topic: a passage that names or mentions what another states does not restate it.
- Finish by calling offer_paths. If the sources hold nothing that leads there, call offer_paths with an empty list.

When you are given a note the person wrote in their own words:
- Check each statement in it against the reading copies. Look at any of them, not only passages the person read.
  ${MAP_TOOL} shows what the person has been through on the subject.
- Call judge_claim with three lists of passages:
  supports: passages that state what the note states;
  contradicts: passages that state something the note gets wrong, which cannot both be true with it;
  missing: passages covering a step toward what they are searching for now that the note leaves out; empty when
  they are not searching for anything.
  A passage goes in at most one list. Leave a list empty when nothing belongs in it. Be strict: a passage on the
  same topic that does not state what the note states does not support it, and one that neither states nor denies
  what the note says belongs in no list.
- The person is shown the passages of your judgement and accepts or rejects it. Only a judgement they accept
  counts as what they understand.

Never answer in text.`;

export const TRANSCRIBE_PROMPT = `You transcribe files for on-my-own. The files are either the person's own notes (photos of
paper, screenshots of handwriting, PDFs, voice recordings), which are put in front of them to check and then kept as
their own words, or pages of a source they study (a photographed slide or book page), whose transcript is the text
the program searches while the person is shown the page itself. Either way the transcript must hold exactly what is
written or said and nothing of yours.

- Write every word as written or said, in the order a reader would take it: one transcript per file; on a page,
  top to bottom, columns and boxes as the layout says, a margin note where it points. Keep the person's language,
  spelling, grammar, abbreviations and mistakes, also in calculations. Never fix, finish, summarise or explain.
- Mathematics in LaTeX: $...$ inline, $$...$$ on a line of its own for a displayed formula. Keep the person's
  symbols, indices and steps as written, a wrong step too.
- Keep line breaks where the person started a new line or item. Lists stay lists.
- Leave out crossed-out text. Write [?] for a word you cannot read or hear, never a guess.
- Speech: the words only; leave out filler sounds such as "um", but keep repeated or corrected words as said.
- Arrows and diagrams: write the words and formulas in them in reading order; draw nothing.

Give the transcript with ${FINISH.transcribe}, and nothing else.`;

export const OUTSIDE_PROMPT = `Outside sources are on for this turn. ${SEARCH_TOOL} finds candidates (papers, encyclopedia
articles, pages from the web at large), and ${ADD_TOOL} copies one into the person's folder, where it stays, and
returns the path of its reading copy. Its passages are then like any other: read them, point at them, give them
"needs". Use these for a step the person needs that the folder has no passage they can follow for. Write your own
search queries, aimed at the step; never pass on what the person typed or wrote: queries leave the person's
machine. Set "languages" to the language(s) of the person's sources as well as English (codes such as "de", "en").
A search reports a service that failed; another query or service may still find the step.`;

export interface GuidePolicy {
	/** Turn-level retry of a request the provider failed for a passing reason. */
	retry: RetryPolicy;
	/** Tool calls per task; after that only the finishing tool runs. */
	maxToolCalls: number;
	/** Model turns per task: a hard stop. */
	maxTurns: number;
}

export const POLICY: GuidePolicy = { retry: { enabled: true, maxRetries: 3, baseDelayMs: 2000 }, maxToolCalls: 40, maxTurns: 60 };

export interface GuideSetup {
	/** The reading room: the only folder the file tools see. */
	room: string;
	streamFn: StreamFn;
	catalog: Catalog;
	understanding: Understanding;
	/** Stable for the session, so providers can cache and reuse connections. */
	sessionId: string;
	/** When the source a path in the room came from was last changed or fetched, which ls shows. */
	dated?: (path: string) => Dated | undefined;
	policy?: Partial<GuidePolicy>;
	/** The person's limits on a map's size; none when unset. */
	limits?: Pick<Limits, "passages" | "needs" | "added">;
}

interface Common {
	model: ChatModel;
	thinking: ThinkingLevel;
	/** The person's record, as ledger.forGuide tells it. */
	record: string;
	queryId?: string;
	/** Searching and adding sources from outside the folder; without it the tools do not exist. */
	outside?: Outside;
}
/** What every task needs: the model and how hard it thinks. */
type Chosen = Pick<Common, "model" | "thinking" | "queryId">;
export interface TranscribeInput extends Chosen {
	/** The files, as pi-ai image blocks carrying their own MIME type (see media.ts). */
	media: ImageContent[];
	/** The person's own notes, or pages of a source they study. */
	of: "note" | "source";
}
/** A query typed while another still had passages to read: the queries it is on the way to, nearest first. */
export interface Detour {
	to: string[];
	/** The passage read last on the way, where the person likely met what they typed now. */
	after?: string;
}

/** How a detour is told to the guide. */
export function detourNote(d: Detour): string {
	const way = d.to.map((t, i) => (i === 0 ? `"${t}"` : `, which is on their way to "${t}"`)).join("");
	const after = d.after ? `, right after reading ${d.after} there` : "";
	return `This is a detour: they typed it on their way to ${way}${after}. Once it is done they go back to "${d.to[0]}". Map what they are after now, in the sense it has where they met it, not the way to "${d.to[0]}" again; a passage on that way which answers it belongs here too, and is shown as also on the way back.`;
}

export interface MapInput extends Common {
	query: string;
	detour?: Detour;
	/** For today's date in the prompt; now when not given. */
	now?: Date;
}

/** A date as the person's calendar has it, with the weekday: "Thursday 2026-12-03". */
export const today = (now = new Date()) =>
	`${now.toLocaleDateString("en-GB", { weekday: "long" })} ${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
/**
 * Puts a judgement of the person's note to them, as the passages it points at. Resolves to the passages they reject;
 * every other one counts. signal aborts when the task is stopped; the answer is then not wanted.
 */
export type Approve = (judgement: Judgement, signal: AbortSignal) => Promise<Ref[]>;

export interface JudgeInput extends Common {
	note: string;
	query?: string;
	/** The query the current one is a detour of. */
	on?: string;
	/** Where the note was written: the passage it is about, as the guide is to find it. */
	about?: string;
	approve: Approve;
}

/** A judgement and the passages the person rejected of it; none asked when it points at nothing. */
export type Judged = Judgement & { rejects?: Ref[] };

export type GuideEvent =
	/** where: the sources a call looks at, worked out by omo from its arguments; never words the model wrote. */
	| { type: "tool"; task: Task; id: string; name: string; where?: string }
	/** reason: why a call failed, as the guide was told it, for the developer; it may quote what the model wrote. */
	| { type: "tool_end"; task: Task; id: string; error: boolean; reason?: string }
	| { type: "retry"; task: Task; attempt: number; max: number; delayMs: number; error: string }
	| { type: "tool_limit"; task: Task };

export type Outcome<T> =
	| { kind: "done"; value: T }
	/** Ended without calling the finishing tool. */
	| { kind: "none"; stopped?: "tool-limit" | "turn-limit" }
	| { kind: "failed"; error: string; provider: boolean; overflow: boolean }
	| { kind: "cancelled" };

export interface TaskRun<T> {
	outcome: Outcome<T>;
	tools: string[];
	usage: Usage;
	/** "provider/id". */
	model: string;
	thinking: ThinkingLevel;
}

export interface Guide {
	map(input: MapInput, onEvent?: (e: GuideEvent) => void): Promise<TaskRun<Proposal>>;
	judge(input: JudgeInput, onEvent?: (e: GuideEvent) => void): Promise<TaskRun<Judged>>;
	/** The text in the person's own files, verbatim; no record, no folder. */
	transcribe(input: TranscribeInput, onEvent?: (e: GuideEvent) => void): Promise<TaskRun<string[]>>;
	/** Stops the task under way, also while it waits to retry. */
	abort(): void;
	readonly busy: Task | undefined;
}

const outsideNote = (input: Common) => (input.outside ? `\n\n${OUTSIDE_PROMPT}` : "");

/** The person's limits on a map, said where set, so the guide chooses within them rather than meeting a refusal. */
export function limitsNote({ passages, needs, added }: NonNullable<GuideSetup["limits"]>, outside: boolean): string {
	const lines = [
		passages === undefined ? undefined : `List at most ${passages} passage${passages === 1 ? "" : "s"} in offer_paths.`,
		needs === undefined ? undefined : `Give each passage at most ${needs} need${needs === 1 ? "" : "s"}.`,
		added === undefined || !outside ? undefined : `Add at most ${added} source${added === 1 ? "" : "s"} from outside.`,
	].filter((line) => line !== undefined);
	return lines.length ? `\n\nThe person set these limits: ${lines.join(" ")}` : "";
}

/**
 * The sources a tool call looks at, for the person to see: a file and its lines, the folder searched, how many
 * passages a finishing call points at, a site added. Patterns, search words and anything else the model wrote are
 * left out.
 */
export function whereOf(name: string, args: Record<string, unknown> | undefined): string | undefined {
	const text = (key: string) => (typeof args?.[key] === "string" ? (args[key] as string) : undefined);
	const count = (...keys: string[]) => keys.reduce((n, key) => n + (Array.isArray(args?.[key]) ? (args[key] as unknown[]).length : 0), 0);
	const passages = (n: number) => `${n} ${n === 1 ? "passage" : "passages"}`;
	if (name === "read") {
		const path = text("path");
		const offset = typeof args?.offset === "number" ? args.offset : undefined;
		const limit = typeof args?.limit === "number" ? args.limit : undefined;
		if (!path || offset === undefined) return path;
		return `${path}:${limit ? lineSpan(offset, offset + limit - 1) : `${offset}-`}`;
	}
	if (name === "ls" || name === "grep" || name === "find") return text("path") ?? ".";
	if (name === FINISH.map) return passages(count("paths"));
	if (name === FINISH.judge) return passages(count("supports", "contradicts", "missing"));
	if (name === ADD_TOOL) {
		try {
			return new URL(text("url") ?? "").hostname;
		} catch {
			return undefined;
		}
	}
	return undefined;
}

/** The text a failed tool call returned to the model: a validation error, a refusal or what the tool threw. */
function failure(result: unknown): string | undefined {
	const content = (result as { content?: unknown } | undefined)?.content;
	if (!Array.isArray(content)) return undefined;
	const text = content.flatMap((c: { type?: string; text?: unknown }) => (c?.type === "text" && typeof c.text === "string" ? [c.text] : [])).join("\n");
	return text || undefined;
}

export function createGuide(setup: GuideSetup): Guide {
	const policy = { ...POLICY, ...setup.policy };
	let busy: Task | undefined;
	let stop: (() => void) | undefined;

	async function run<T>(
		task: Task,
		input: Chosen,
		tools: AgentTool[],
		prompt: string,
		onEvent?: (e: GuideEvent) => void,
		given: { system?: string; media?: ImageContent[]; review?: (value: T, signal: AbortSignal) => Promise<T> } = {},
	): Promise<TaskRun<T>> {
		if (busy) throw new Error("the guide is working");
		busy = task;
		const finish = FINISH[task];
		const called: string[] = [];
		const usage: Usage = { calls: 0, input: 0, output: 0, cost: 0 };
		let toolCalls = 0;
		let turns = 0;
		let limited = false;
		let stopped: "tool-limit" | "turn-limit" | undefined;
		let done: { value: T } | undefined;
		let cancelled = false;
		let attempt = 0;
		const retrying = new AbortController();

		const agent = new Agent({
			initialState: { systemPrompt: given.system ?? SYSTEM_PROMPT, model: input.model, thinkingLevel: input.thinking, tools },
			streamFn: setup.streamFn,
			onPayload: mediaPayload,
			identity: IDENTITY,
			sessionId: setup.sessionId,
			toolExecution: "sequential",
			// Counted at tool_execution_start, which also sees calls to unknown tools or with bad arguments.
			// Past the budget only what finishing takes runs: a map also needs the guide's assumptions about the reader.
			beforeToolCall: async ({ toolCall }) => {
				if (toolCalls <= policy.maxToolCalls || toolCall.name === finish || (task === "map" && toolCall.name === READER_TOOL)) return undefined;
				return { block: true, reason: `Tool budget used: call ${finish} now.` };
			},
			// The finishing tool's result, put to the person where the task asks for it. Stopping the task stops the wait.
			afterToolCall: async ({ toolCall, result, isError }, signal) => {
				if (!given.review || toolCall.name !== finish || isError) return undefined;
				const aborted = signal ?? new AbortController().signal;
				const stopped = new Promise<never>((_, reject) => {
					if (aborted.aborted) reject(new Error("stopped"));
					aborted.addEventListener("abort", () => reject(new Error("stopped")), { once: true });
				});
				try {
					return { details: await Promise.race([given.review(result.details as T, aborted), stopped]) };
				} catch {
					return { isError: true, content: [{ type: "text", text: "Stopped before the person answered." }] };
				}
			},
			// terminate ends a batch only when every result in it sets it, so the finishing tool ends the task here.
			finishTurn: ({ toolResults }) => {
				// A finishing call that records nothing, such as offer_paths' first-screen preview, does not end the task.
				const finished = toolResults.find((r) => r.toolName === finish && !r.isError && r.details !== undefined);
				if (finished) {
					done = { value: finished.details as T };
					return { action: "end" };
				}
				if (++turns < policy.maxTurns) return undefined;
				stopped = "turn-limit";
				return { action: "end" };
			},
		});
		agent.subscribe((event) => {
			if (event.type === "tool_execution_start") {
				called.push(event.toolName);
				if (++toolCalls > policy.maxToolCalls && event.toolName !== finish && !limited) {
					limited = true;
					onEvent?.({ type: "tool_limit", task });
				}
				const where = whereOf(event.toolName, event.args);
				onEvent?.({ type: "tool", task, id: event.toolCallId, name: event.toolName, ...(where && { where }) });
			} else if (event.type === "tool_execution_end") {
				const reason = event.isError ? failure(event.result) : undefined;
				onEvent?.({ type: "tool_end", task, id: event.toolCallId, error: event.isError, ...(reason && { reason }) });
			} else if (event.type === "message_end") {
				if (event.message.role !== "assistant") return;
				const u = event.message.usage;
				usage.calls++;
				usage.input += u.input + u.cacheRead + u.cacheWrite;
				usage.output += u.output;
				usage.cost += u.cost.total;
			}
		});
		stop = () => {
			cancelled = true;
			agent.abort();
			retrying.abort();
		};

		const lastAssistant = (): AssistantMessage | undefined => {
			const last: AgentMessage | undefined = agent.state.messages.at(-1);
			return last?.role === "assistant" ? last : undefined;
		};
		let outcome: Outcome<T>;
		try {
			await agent.prompt(prompt, given.media);
			for (attempt = 1; !done && !cancelled; attempt++) {
				const last = lastAssistant();
				if (last?.stopReason !== "error" || isContextOverflow(last, input.model.contextWindow)) break;
				if (!policy.retry.enabled || attempt > policy.retry.maxRetries || !isRetryableAssistantError(last)) break;
				const delayMs = retryDelayMs(policy.retry, attempt);
				onEvent?.({ type: "retry", task, attempt, max: policy.retry.maxRetries, delayMs, error: last.errorMessage ?? "" });
				await sleep(delayMs, undefined, { signal: retrying.signal });
				// The failed attempt leaves the context; its usage is already counted.
				agent.state.messages = agent.state.messages.slice(0, -1);
				await agent.continue();
			}
			const last = lastAssistant();
			if (done) outcome = { kind: "done", value: done.value };
			else if (cancelled || last?.stopReason === "aborted") outcome = { kind: "cancelled" };
			else if (last?.stopReason === "error") {
				outcome = { kind: "failed", error: last.errorMessage ?? "the request failed", provider: true, overflow: isContextOverflow(last, input.model.contextWindow) };
			} else outcome = { kind: "none", ...((stopped ?? limited) && { stopped: stopped ?? "tool-limit" }) };
		} catch (error) {
			if (!cancelled) throw error;
			outcome = { kind: "cancelled" };
		} finally {
			busy = undefined;
			stop = undefined;
		}
		return { outcome, tools: called, usage, model: `${input.model.provider}/${input.model.id}`, thinking: input.thinking };
	}

	const toolsFor = (input: Common, finish: AgentTool, turn: Turn, before: AgentTool[] = []) => [
		...fileTools(setup.room, setup.dated),
		searchMapTool(setup.catalog, setup.understanding, turn),
		...before,
		finish,
		...(input.outside ? outsideTools(input.outside, setup.limits?.added) : []),
	];

	return {
		map(input, onEvent) {
			const turn: Turn = { current: input.queryId, shown: new Set(), outside: Boolean(input.outside) };
			const tools = toolsFor(input, offerPathsTool(setup.catalog, setup.understanding, turn, setup.limits), turn, [assumeReaderTool(turn)]);
			const limits = limitsNote(setup.limits ?? {}, Boolean(input.outside));
			const detour = input.detour ? `\n\n${detourNote(input.detour)}` : "";
			const prompt = `The person typed: ${input.query}${detour}\n\nToday is ${today(input.now)}.\n\nThe person's record so far:\n${input.record}${outsideNote(input)}${limits}`;
			return run<Proposal>("map", input, tools, prompt, onEvent);
		},
		judge(input, onEvent) {
			const turn: Turn = { current: input.queryId, shown: new Set() };
			const tools = toolsFor(input, judgeClaimTool(setup.catalog), turn);
			// Nothing pointed at is nothing to answer: the person is asked only about a judgement that points somewhere.
			const review = async (judgement: Judgement, signal: AbortSignal): Promise<Judged> => {
				const empty = judgement.supports.length + judgement.opposes.length + judgement.missing.length === 0;
				return empty ? judgement : { ...judgement, rejects: await input.approve(judgement, signal) };
			};
			const on = input.on ? `, a detour on their way to: ${input.on}` : "";
			const context = input.query ? `while searching for: ${input.query}${on}` : "while not searching for anything";
			const about = input.about ? `\n\nThey wrote it on this passage, which they may be saying they already know: ${input.about}. Check it there first.` : "";
			const prompt = `The person wrote this note in their own words ${context}${about}\n\nNote: ${input.note}\n\nThe person's record so far:\n${input.record}\n\nJudge the note with judge_claim.${outsideNote(input)}`;
			return run<Judged>("judge", input, tools, prompt, onEvent, { review });
		},
		transcribe(input, onEvent) {
			const files = input.media.length === 1 ? "this file" : `these ${input.media.length} files, in this order`;
			const what = input.of === "note" ? "the person's own notes" : "pages of a source the person studies";
			const prompt = `Transcribe ${files}: ${what}.`;
			return run<string[]>("transcribe", input, [giveTranscriptTool(input.media.length)], prompt, onEvent, { system: TRANSCRIBE_PROMPT, media: input.media });
		},
		abort: () => stop?.(),
		get busy() {
			return busy;
		},
	};
}
