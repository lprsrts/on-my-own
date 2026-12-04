// Which model each task runs on and how hard it thinks: named for this run, else config.json, else a default.
import { clampThinkingLevel, getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { readConfig, updateConfig } from "./config.ts";
import type { Task } from "./guide.ts";
import { type ChatModel, defaultModel, type Runtime, resolveModel, type ThinkingLevel } from "./models.ts";

/** What /model and /thinking apply to: one task, or every task. */
export type Scope = Task | "all";

/** For one session only, never saved: tests name models this way. A name may end in ":level". */
export interface Overrides {
	model?: string;
	models?: Partial<Record<Task, string>>;
	/** Most tokens one model reply may use. Providers that hold back credit per request hold back less with a lower limit. */
	maxOutputTokens?: number;
}

export interface Choice {
	model: ChatModel;
	/** Clamped to what the model can do: "off" for a model that cannot think. */
	thinking: ThinkingLevel;
	/** The levels the model offers. */
	levels: readonly ThinkingLevel[];
}

/**
 * A saved name that no longer resolves throws when it is the task's own (where), and is passed over as the default.
 * One whose provider is not signed in is passed over.
 */
function saved(runtime: Runtime, name: string | undefined, where?: string) {
	try {
		const resolved = name ? resolveModel(name, runtime) : undefined;
		return resolved && runtime.status(resolved.model.provider) ? resolved : undefined;
	} catch (error) {
		if (where) throw new Error(`${where} in config.json: ${error instanceof Error ? error.message : String(error)}`);
		return undefined;
	}
}

/**
 * The model and level a task runs at now. config.json is read again on every call, so a change made by another omo
 * is seen at the next task. Undefined when no model is usable. A bad name in the overrides or saved for the task
 * throws; a model named in the overrides is chosen even when its provider is not signed in.
 */
export function choose(task: Task, runtime: Runtime, dir: string, overrides: Overrides = {}): Choice | undefined {
	const config = readConfig(dir);
	const name = overrides.models?.[task] ?? overrides.model;
	const override = name ? resolveModel(name, runtime) : undefined;
	const kept = override ? undefined : (saved(runtime, config.models?.[task], `models.${task}`) ?? saved(runtime, config.defaultModel));
	let model = override?.model ?? kept?.model ?? defaultModel(runtime);
	if (!model) return undefined;
	if (overrides.maxOutputTokens) model = { ...model, maxTokens: Math.min(model.maxTokens, overrides.maxOutputTokens) };
	const wanted = override?.thinking ?? kept?.thinking ?? config.thinking?.[task] ?? config.defaultThinking ?? "medium";
	return { model, thinking: clampThinkingLevel(model, wanted), levels: getSupportedThinkingLevels(model) };
}

const nameOf = (model: ChatModel) => `${model.provider}/${model.id}`;

/** Keeps the model for the scope in config.json; for every task, it replaces each task's own. */
export function saveModel(scope: Scope, model: ChatModel, dir: string): void {
	updateConfig((config) => {
		if (scope === "all") {
			config.defaultModel = nameOf(model);
			config.models = {};
		} else config.models = { ...config.models, [scope]: nameOf(model) };
	}, dir);
}

/** Keeps the level for the scope in config.json; for every task, it replaces each task's own. */
export function saveThinking(scope: Scope, level: ThinkingLevel, dir: string): void {
	updateConfig((config) => {
		if (scope === "all") {
			config.defaultThinking = level;
			config.thinking = {};
		} else config.thinking = { ...config.thinking, [scope]: level };
	}, dir);
}
