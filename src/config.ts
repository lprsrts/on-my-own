// omo's own settings folder: sign-ins (auth.json), custom models (models.json) and omo's settings (config.json).
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { writeAtomic } from "./credentials.ts";
import type { ThinkingLevel } from "./models.ts";

// Made absolute, so a relative OMO_DIR cannot put the store inside the sources folder omo is run from.
const omoDir = () => (process.env.OMO_DIR ? resolve(process.env.OMO_DIR) : undefined);
// An XDG base folder, used only when absolute, as the XDG spec says.
const xdg = (name: "XDG_CONFIG_HOME" | "XDG_DATA_HOME") => {
	const dir = process.env[name];
	return dir && isAbsolute(dir) ? join(dir, "omo") : undefined;
};

/** OMO_DIR, else $XDG_CONFIG_HOME/omo, else ~/.omo. */
export const configDir = (): string => omoDir() ?? xdg("XDG_CONFIG_HOME") ?? join(homedir(), ".omo");

/**
 * The person's own store: reading rooms, web originals, page images, logs. OMO_DIR alone moves both this and the
 * settings folder. $OMO_DIR/data, else $XDG_DATA_HOME/omo, else ~/.omo/data.
 */
export function dataDir(): string {
	const dir = omoDir();
	if (dir) return join(dir, "data");
	return xdg("XDG_DATA_HOME") ?? join(homedir(), ".omo", "data");
}

export interface Config {
	/** Model for every task without its own, "provider/id". Set with /model for all tasks. */
	defaultModel?: string;
	/** A model for one task, as provider/id, where it should differ from the default model. */
	models?: { map?: string; judge?: string; transcribe?: string };
	/** Level for every task without its own. Set with /thinking for all tasks. */
	defaultThinking?: ThinkingLevel;
	/** A thinking level for one task, where it should differ from the default level. */
	thinking?: { map?: ThinkingLevel; judge?: ThinkingLevel; transcribe?: ThinkingLevel };
	/** "system" (default), "dark" or "light". */
	theme?: string;
	/** "fullscreen" (default): omo scrolls the whole record itself. "inline": in the terminal's scrollback. */
	screen?: string;
	/** Where /export last wrote: the folder each exported folder gets a directory in. */
	exportTo?: string;
	/** This installation's id, given to sign-ins that ask for one. */
	deviceId?: string;
	/** Whether the guide may search for sources outside the folder when omo starts. */
	outside?: boolean;
	/** Limits on the hidden guide, each a whole number above 0. Unset, a map has no size limit. */
	limits?: Limits;
}

export interface Limits {
	/** Most passages a map lists. */
	passages?: number;
	/** Most passages one passage of a map needs first. */
	needs?: number;
	/** Most sources from outside the folder the guide adds in one task. */
	added?: number;
	/** Tool calls per task, after which only the finishing tool runs; 40 when unset. */
	toolCalls?: number;
	/** Model turns per task, a hard stop; 60 when unset. */
	turns?: number;
}

const LIMITS: (keyof Limits)[] = ["passages", "needs", "added", "toolCalls", "turns"];

/** config.json's limits, checked: an unknown key, or a value that is not a whole number above 0, stops omo. */
export function limitsOf(config: Config): Limits {
	const limits = config.limits ?? {};
	for (const [key, value] of Object.entries(limits)) {
		if (!LIMITS.includes(key as keyof Limits)) throw new Error(`config.json: limits.${key} is not a limit (${LIMITS.join(", ")})`);
		if (!Number.isInteger(value) || (value as number) < 1) throw new Error(`config.json: limits.${key} must be a whole number above 0`);
	}
	return limits;
}

export function readConfig(dir = configDir()): Config {
	try {
		return JSON.parse(readFileSync(join(dir, "config.json"), "utf8")) as Config;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
		throw error;
	}
}

export function writeConfig(config: Config, dir = configDir()): void {
	writeAtomic(join(dir, "config.json"), `${JSON.stringify(config, null, "\t")}\n`);
}

/** Re-reads the file, applies the change, writes it, returns the result, so fields set elsewhere are kept. */
export function updateConfig(change: (config: Config) => void, dir = configDir()): Config {
	const config = readConfig(dir);
	change(config);
	writeConfig(config, dir);
	return config;
}

/** The stored deviceId, created and stored on first use. */
export function deviceId(dir = configDir()): string {
	const stored = readConfig(dir).deviceId;
	if (stored) return stored;
	return updateConfig((config) => {
		config.deviceId ??= randomUUID();
	}, dir).deviceId as string;
}
