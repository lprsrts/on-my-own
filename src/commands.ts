// The prompt's slash commands, with completion that knows the guide: its tasks, the models signed in to, the
// thinking levels each task's model offers, the providers to sign in to.
import { MODEL_THINKING_LEVELS } from "@earendil-works/pi-ai/providers/model-schema";
import { type AutocompleteItem, CombinedAutocompleteProvider, fuzzyFilter, type SlashCommand } from "@earendil-works/pi-tui";
import { providerCompletions } from "./auth.ts";
import type { Scope } from "./choices.ts";
import { TASKS, type Task } from "./guide.ts";
import type { ChatModel, ThinkingLevel } from "./models.ts";
import type { Session } from "./session.ts";

/** What the commands read: each task's choice and the models signed in to. */
type Guide = Pick<Session, "choice" | "runtime">;

/** What each task is called on screen. */
export const TASK_SHORT: Record<Task, string> = { map: "paths", judge: "notes", transcribe: "transcripts" };

/** The task whose model and levels stand for the scope: for every task, the paths task's. */
const lead = (scope: Scope): Task => (scope === "all" ? "map" : scope);

export const scopeModel = (guide: Guide, scope: Scope) => guide.choice(lead(scope))?.model;

/** The level a task runs at; "off" without a model. */
export const thinkingOf = (guide: Guide, task: Task): ThinkingLevel => guide.choice(task)?.thinking ?? "off";

export const scopeThinking = (guide: Guide, scope: Scope) => thinkingOf(guide, lead(scope));

/** The levels the scope's model offers; for every task, those any task's model offers, as each task clamps its own. */
export function scopeLevels(guide: Guide, scope: Scope): ThinkingLevel[] {
	const offered = (scope === "all" ? TASKS : [scope]).flatMap((task) => guide.choice(task)?.levels ?? []);
	return MODEL_THINKING_LEVELS.filter((level) => offered.includes(level));
}

export const scopeLabel = (scope: Scope) => (scope === "all" ? "all tasks" : TASK_SHORT[scope]);

/** A model's id, with its provider when another signed-in provider offers the same id. */
export function modelLabel(guide: Guide, model: ChatModel): string {
	const same = guide.runtime.available().filter((m) => m.id === model.id);
	return same.length > 1 ? `${model.provider}/${model.id}` : model.id;
}

export function modelId(guide: Guide, scope: Scope): string {
	const model = scopeModel(guide, scope);
	return model ? modelLabel(guide, model) : "no model";
}

/** A task named first, and what follows it; without one, every task and the whole text. */
export function splitScope(text: string): { scope: Scope; term: string } {
	const [first = "", ...rest] = text.trim().split(/\s+/);
	if (TASKS.includes(first as Task)) return { scope: first as Task, term: rest.join(" ") };
	return { scope: "all", term: text.trim() };
}

/**
 * The model signed in to that the term names exactly: "provider/id", or an id only one provider offers,
 * ignoring case. Anything else is left to the model selector's search.
 */
export function exactModel(term: string, models: readonly ChatModel[]): ChatModel | undefined {
	const wanted = term.trim().toLowerCase();
	const named = models.find((m) => `${m.provider}/${m.id}`.toLowerCase() === wanted);
	if (named) return named;
	const bare = models.filter((m) => m.id.toLowerCase() === wanted);
	return bare.length === 1 ? bare[0] : undefined;
}

/** The level asked for, as the scope's model spells it, if it offers it. */
export const exactLevel = (term: string, levels: readonly ThinkingLevel[]) => levels.find((l) => l === term.trim().toLowerCase());

/** A completion's mark for the tasks in the scope that use it now. */
function nowFor(scope: Scope, uses: (task: Task) => boolean) {
	const tasks = TASKS.filter((t) => (scope === "all" || t === scope) && uses(t));
	return tasks.length ? `now for ${tasks.map((t) => TASK_SHORT[t]).join(" and ")}` : undefined;
}

/** Model completions: "provider/id" fuzzy-matched, each marked with the tasks that use it. */
function modelItems(guide: Guide, scope: Scope, prefix: string, before: string): AutocompleteItem[] {
	const uses = (m: ChatModel) => (t: Task) => {
		const used = scopeModel(guide, t);
		return used?.provider === m.provider && used.id === m.id;
	};
	return fuzzyFilter([...guide.runtime.available()], prefix, (m) => `${m.id} ${m.provider} ${m.provider}/${m.id} ${m.name ?? ""}`).map((m) => ({
		value: `${before}${m.provider}/${m.id}`,
		label: m.id,
		description: [m.provider, nowFor(scope, uses(m))].filter(Boolean).join(" · "),
	}));
}

function levelItems(guide: Guide, scope: Scope, prefix: string, before: string): AutocompleteItem[] {
	return fuzzyFilter(scopeLevels(guide, scope), prefix, (l) => l).map((level) => ({
		value: `${before}${level}`,
		label: level,
		description: nowFor(scope, (t) => thinkingOf(guide, t) === level),
	}));
}

/**
 * Completion for "[task] <choice>": while the first word is being typed, the task words and every choice for all
 * tasks; after a task word and a space, that task's choices, completed with the task word in front.
 */
function scoped(prefix: string, task: (t: Task) => string, items: (scope: Scope, term: string, before: string) => AutocompleteItem[]) {
	if (/\s/.test(prefix)) {
		const { scope, term } = splitScope(prefix);
		return items(scope, term, scope === "all" ? "" : `${scope} `);
	}
	const words = TASKS.filter((t) => t.startsWith(prefix)).map((t) => ({ value: `${t} `, label: t, description: task(t) }));
	return [...words, ...items("all", prefix, "")];
}

export const modelCompletions = (guide: Guide, prefix: string) =>
	scoped(prefix, (t) => `${TASK_SHORT[t]} · ${modelId(guide, t)}`, (scope, term, before) => modelItems(guide, scope, term, before));

export const thinkingCompletions = (guide: Guide, prefix: string) =>
	scoped(prefix, (t) => `${TASK_SHORT[t]} · ${thinkingOf(guide, t)}`, (scope, term, before) => levelItems(guide, scope, term, before));

export function slashCommands(guide: Guide): SlashCommand[] {
	return [
		{ name: "note", description: "Write a note and have it checked", argumentHint: "<text>" },
		{ name: "add", description: "Add a web page or PDF", argumentHint: "<web address>" },
		{
			name: "outside",
			description: "Search outside this folder",
			argumentHint: "on|off",
			getArgumentCompletions: (prefix) => ["on", "off"].filter((v) => v.startsWith(prefix)).map((v) => ({ value: v, label: v })),
		},
		{
			name: "model",
			description: "Set the model",
			argumentHint: "[map|judge|transcribe] [model]",
			getArgumentCompletions: (prefix) => modelCompletions(guide, prefix),
		},
		{
			name: "thinking",
			description: "Set the thinking level",
			argumentHint: "[map|judge|transcribe] [level]",
			getArgumentCompletions: (prefix) => thinkingCompletions(guide, prefix),
		},
		{
			name: "login",
			description: "Sign in to a provider",
			argumentHint: "[provider]",
			getArgumentCompletions: (prefix) => providerCompletions(guide.runtime, prefix),
		},
		{ name: "logout", description: "Sign out" },
		{ name: "history", description: "Show and continue an earlier query" },
		{ name: "back", description: "Leave this detour for the query it came from" },
		{ name: "check", description: "Check the note left unchecked when omo was quit" },
		{ name: "judgements", description: "Review judged notes" },
		{ name: "record", description: "Show your record" },
		{ name: "data", description: "Manage stored data" },
		{ name: "export", description: "Write this folder's record as Markdown, for Obsidian or any Markdown viewer", argumentHint: "[folder]" },
		{ name: "fullscreen", description: "Show the whole record, scrolling, with the prompt below it" },
		{ name: "inline", description: "Draw in the terminal's own scrollback" },
		{ name: "quit", description: "Quit" },
	];
}

/**
 * pi-tui's completion, with two changes for commands that complete their own arguments. Tab after the command asks
 * for file paths in pi-tui; here it lists the arguments. And an argument typed in full lists nothing, since Enter on
 * a list would only rewrite the text, and a second Enter would be needed to run the command.
 */
export class CommandCompletion extends CombinedAutocompleteProvider {
	private readonly slash: SlashCommand[];
	constructor(commands: SlashCommand[], root: string) {
		super(commands, root);
		this.slash = commands;
	}

	override async getSuggestions(lines: string[], cursorLine: number, cursorCol: number, options: { signal: AbortSignal; force?: boolean }) {
		const name = /^\s*\/(\S+)\s/.exec((lines[cursorLine] ?? "").slice(0, cursorCol))?.[1];
		if (!this.slash.find((c) => c.name === name)?.getArgumentCompletions) return super.getSuggestions(lines, cursorLine, cursorCol, options);
		const found = await super.getSuggestions(lines, cursorLine, cursorCol, { ...options, force: false });
		const typed = found?.prefix.trim().toLowerCase();
		return found?.items.some((item) => item.value.trim().toLowerCase() === typed) ? null : found;
	}
}
