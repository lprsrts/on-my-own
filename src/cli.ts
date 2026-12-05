// omo from the shell: with no command it opens the interface on a folder; with one it tells of your record, or exports
// it, and exits. Nothing here asks a model, and nothing here reads or changes the sources folders: what it tells is
// read from the record and the copies omo keeps of the folders.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { parseArgs, styleText } from "node:util";
import { completion, type Shell, SHELLS } from "./completion.ts";
import { readConfig, updateConfig } from "./config.ts";
import type { Entry, Folder, RecordView } from "./export.ts";

// The record's readers are loaded when a command needs them: --help, --version and completion answer at once.
const load = async () => {
	const [exported, ledger, room, sources, store, units] = await Promise.all([
		import("./export.ts"),
		import("./ledger.ts"),
		import("./room.ts"),
		import("./sources.ts"),
		import("./store.ts"),
		import("./units.ts"),
	]);
	return { ...exported, ...ledger, ...room, ...sources, ...store, ...units };
};
type Loaded = Awaited<ReturnType<typeof load>>;

export const COMMANDS = ["record", "history", "folders", "export", "completion", "help"] as const;

const HELP = `omo: a search engine that knows what you understand

Usage
  omo [folder]          open omo on a folder of sources, the current one by default
  omo record            what you understand: understood, read, faded, contradicted, and what is next
  omo history           your queries, each detour under the query it was on the way to
  omo folders           the folders omo keeps a record of, and what was done in each
  omo export [place]    your whole record as an Obsidian vault, at the place given, the one used last, or ~/omo-export
  omo completion [zsh|bash]
                        tab completion for the shell, to load at its start: eval "$(omo completion zsh)" in ~/.zshrc

Options
  -f, --folder <dir>    the folder record and history tell of: by default the current one, or every folder when omo
                        has no record of the current one
  -a, --all             every folder
      --json            as JSON, for scripts and agents
  -h, --help            this help
  -v, --version         omo's version

A folder named like a command opens with a path: omo ./record
`;

/** Where the CLI reads and writes: the shell's by default, a test's own in tests. */
export interface Io {
	out: (text: string) => void;
	err: (text: string) => void;
	cwd: string;
	/** The store, and the settings folder. */
	data: string;
	config?: string;
	/** The person's shell, as $SHELL names it: which completion script to print when none is named. */
	shell?: string;
	/** Whether out is a terminal, so headings may be styled. */
	tty?: boolean;
}

/** What to do after the command line is read: exit with a code, or open the interface on a folder. */
export type Next = { exit: number } | { open: string | undefined };

export async function runCli(args: string[], io: Io): Promise<Next> {
	let parsed: ReturnType<typeof parse>;
	try {
		parsed = parse(args);
	} catch (error) {
		io.err(`omo: ${error instanceof Error ? error.message : String(error)}\nomo --help tells what omo takes\n`);
		return { exit: 2 };
	}
	const { values, positionals } = parsed;
	const [command, ...rest] = positionals;
	if (values.version) {
		io.out(`${version()}\n`);
		return { exit: 0 };
	}
	if (values.help || command === "help") {
		io.out(HELP);
		return { exit: 0 };
	}
	if (!COMMANDS.includes(command as (typeof COMMANDS)[number])) {
		if (positionals.length > 1 || values.folder || values.all || values.json) {
			io.err(`omo: ${positionals.length > 1 ? `one folder to open, not ${positionals.length}` : "options go with a command"}\nomo --help tells what omo takes\n`);
			return { exit: 2 };
		}
		return { open: command };
	}
	if (command === "completion") {
		const shell = rest[0] ?? basename(io.shell ?? "");
		if (rest.length > 1 || !SHELLS.includes(shell as Shell)) {
			io.err(`omo completion takes a shell: ${SHELLS.join(" or ")}\n`);
			return { exit: 2 };
		}
		io.out(completion(shell as Shell));
		return { exit: 0 };
	}
	if (command !== "export" && rest.length) {
		io.err(`omo ${command} takes no ${rest.length === 1 ? "argument" : "arguments"}: ${rest.join(" ")}\n`);
		return { exit: 2 };
	}
	try {
		const m = await load();
		if (command === "folders") return await folders(m, io, values.json);
		if (!existsSync(join(io.data, "ledger.jsonl"))) {
			io.err("omo has no record yet: open a folder with omo to begin one\n");
			return { exit: 1 };
		}
		if (command === "export") return exportCommand(m, io, rest.join(" "), values.json);
		const record = m.readRecord({ data: io.data });
		const chosen = choose(m, record, io, values.folder, values.all);
		if ("exit" in chosen) return chosen;
		return command === "record" ? recordCommand(m, record, chosen, io, values.json) : historyCommand(record, chosen, io, values.json);
	} catch (error) {
		io.err(`omo: ${error instanceof Error ? error.message : String(error)}\n`);
		return { exit: 1 };
	}
}

const parse = (args: string[]) =>
	parseArgs({
		args,
		allowPositionals: true,
		options: {
			folder: { type: "string", short: "f" },
			all: { type: "boolean", short: "a" },
			json: { type: "boolean" },
			help: { type: "boolean", short: "h" },
			version: { type: "boolean", short: "v" },
		},
	});

function version(): string {
	const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
	return pkg.version;
}

/** A path with the home folder as ~. */
const tilde = (path: string) => (path === homedir() || path.startsWith(`${homedir()}/`) ? `~${path.slice(homedir().length)}` : path);
const day = (at: string) => new Date(at).toLocaleDateString("sv");
/** Where you stand, as the JSON names it: in the words the person reads. */
const WORD: Record<Loaded["STANDING"][number]["key"], string> = { understood: "understood", walked: "read", restated: "restated", faded: "faded", contradicted: "contradicted", next: "next", new: "unread" };
const json = (io: Io, value: unknown) => io.out(`${JSON.stringify(value, null, 2)}\n`);

/**
 * The folders to tell of: the one asked for, or every folder; with neither, the current folder if omo has a record of
 * it, else every folder.
 */
function choose(m: Loaded, record: RecordView, io: Io, folder: string | undefined, all: boolean | undefined): Folder[] | { exit: number } {
	if (all) return record.folders;
	const asked = resolve(io.cwd, folder ?? ".");
	const real = existsSync(asked) ? realpathSync.native(asked) : asked;
	const key = basename(m.stateDirOf(io.data, real));
	const found = record.folders.find((f) => f.key === key || f.root === real);
	if (found) return [found];
	if (folder === undefined) return record.folders;
	io.err(`omo has no record of ${tilde(real)} · omo folders lists the folders it has\n`);
	return { exit: 1 };
}

/** Where a passage is: its source, page and lines. */
function place(m: Loaded, e: Entry): string {
	if (!e.o || !e.p) return e.source ?? "a source no longer in the folder";
	const lines = m.lineSpan(e.p.startLine, e.p.endLine);
	if (e.o.kind === "pdf") return `${e.o.label}, lines ${lines}`;
	if (e.o.kind === "web") return e.o.url;
	return e.o.kind === "text" ? `${e.o.label}:${lines}` : e.o.label;
}

function recordCommand(m: Loaded, record: RecordView, chosen: Folder[], io: Io, asJson?: boolean): Next {
	const { STANDING, refKey } = m;
	const { nextFor, inYourWords, queryText } = record;
	const view = chosen.map((f) => {
		const stand = m.standing(record, f);
		return {
			folder: f.name,
			path: f.root,
			passages: Object.fromEntries(
				STANDING.map(({ key }) => [
					key,
					stand.get(key)!.map((e) => ({
						passage: e.name,
						place: place(m, e),
						...(key === "understood" && { inYourWords: (inYourWords.get(refKey(e.ref)) ?? []).map((n) => ({ note: n.text, at: n.at })) }),
						...(key === "next" && { onTheWayTo: nextFor.get(refKey(e.ref))!.map((q) => queryText.get(q)!) }),
					})),
				]),
			),
		};
	});
	if (asJson) {
		json(io, view.map((v) => ({ ...v, passages: Object.fromEntries(STANDING.map(({ key }) => [WORD[key], v.passages[key]])) })));
		return { exit: 0 };
	}
	const bold = (s: string) => (io.tty ? styleText("bold", s) : s);
	const dim = (s: string) => (io.tty ? styleText("dim", s) : s);
	const blocks = view.map((v) => {
		const lines = [bold(`What I understand in ${v.folder}`) + (v.path ? dim(`  ${tilde(v.path)}`) : "")];
		let told = false;
		for (const { key, title } of STANDING) {
			const these = v.passages[key];
			if (!these.length) continue;
			told = true;
			lines.push("", bold(title));
			for (const p of these) {
				lines.push(`  ${p.passage}`, dim(`    ${p.place}`));
				for (const n of p.inYourWords ?? []) lines.push(`    in your words: "${n.note}"`);
				if (p.onTheWayTo) lines.push(`    on the way to: ${p.onTheWayTo.map((q) => `"${q}"`).join(", ")}`);
			}
		}
		if (!told) lines.push("", "nothing read yet");
		return lines.join("\n");
	});
	io.out(`${blocks.join("\n\n")}\n`);
	return { exit: 0 };
}

function historyCommand(record: RecordView, chosen: Folder[], io: Io, asJson?: boolean): Next {
	const view = chosen.map((f) => ({
		folder: f.name,
		path: f.root,
		queries: f.tree.map(({ visit, depth }) => {
			const map = f.ledger.pathsOf(visit.query.id);
			const left = record.understanding.fringe(map, undefined, { current: visit.query.id, available: (ref) => f.catalog?.locate(ref) !== undefined }).length;
			return {
				query: visit.query.text,
				at: visit.at,
				depth,
				...(visit.query.parent && { detourOf: f.ledger.query(visit.query.parent)?.text }),
				read: visit.entries.filter((e) => e.kind === "read").length,
				notes: visit.entries.filter((e) => e.kind === "note").length,
				toRead: left,
			};
		}),
	}));
	if (asJson) {
		json(io, view);
		return { exit: 0 };
	}
	const bold = (s: string) => (io.tty ? styleText("bold", s) : s);
	const dim = (s: string) => (io.tty ? styleText("dim", s) : s);
	const blocks = view.map((v) => {
		const lines = [bold(v.folder) + (v.path ? dim(`  ${tilde(v.path)}`) : "")];
		if (!v.queries.length) lines.push("  no queries yet");
		for (const q of v.queries) {
			const branch = q.depth ? `${"  ".repeat(q.depth - 1)}↳ ` : "";
			const counts = `${q.read} read, ${q.notes} ${q.notes === 1 ? "note" : "notes"}${q.toRead ? `, ${q.toRead} to read` : ""}`;
			lines.push(`  ${day(q.at)}  ${branch}${q.query}${dim(` · ${counts}`)}`);
		}
		return lines.join("\n");
	});
	io.out(`${blocks.join("\n\n")}\n`);
	return { exit: 0 };
}

async function folders(m: Loaded, io: Io, asJson?: boolean): Promise<Next> {
	const events = existsSync(join(io.data, "ledger.jsonl")) ? new m.Ledger(io.data).events : [];
	const known = m.listFolders(io.data, events);
	const view = await Promise.all(
		known.map(async (f) => ({
			folder: f.root ? basename(f.root) : f.key,
			path: f.root,
			there: f.exists,
			queries: f.queries,
			read: f.reads,
			notes: f.notes,
			bytes: f.copies ? await m.storeBytes(join(io.data, "folders", f.key)) : 0,
			used: f.used,
		})),
	);
	if (asJson) {
		json(io, view);
		return { exit: 0 };
	}
	if (!view.length) {
		io.out("no folders yet\n");
		return { exit: 0 };
	}
	const dim = (s: string) => (io.tty ? styleText("dim", s) : s);
	const n = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
	for (const f of view) {
		const where = f.path ? tilde(f.path) : "its place is not known";
		const what = [n(f.queries, "query", "queries"), `${f.read} read`, n(f.notes, "note"), m.formatBytes(f.bytes), ...(f.used ? [`used ${day(f.used)}`] : [])].join(", ");
		io.out(`${f.folder}  ${dim(where)}${f.there ? "" : dim(" (no longer there)")}\n  ${what}\n`);
	}
	return { exit: 0 };
}

function exportCommand(m: Loaded, io: Io, typed: string, asJson?: boolean): Next {
	const to = m.exportPlace(typed, readConfig(io.config).exportTo);
	const done = m.exportRecord({ data: io.data, to });
	updateConfig((config) => {
		config.exportTo = to;
	}, io.config);
	if (asJson) json(io, done);
	else io.out(`exported to ${tilde(done.dir)} · ${m.exportedCounts(done)}\n`);
	return { exit: 0 };
}
