#!/usr/bin/env node
// Entry point: a command tells of the record and exits (cli.ts); otherwise omo opens the sources folder given (or the
// current one) and starts the interface, opening it again when the store changes under it (/data).
import { resolve } from "node:path";
import { styleText } from "node:util";
import { runCli } from "./cli.ts";
import { configDir, dataDir, readConfig } from "./config.ts";
import type { Workspace } from "./session.ts";
import type { Screen } from "./tui.ts";

const dim = (s: string) => styleText("dim", s, { stream: process.stderr });
const fail = (error: unknown): never => {
	process.stderr.write(`error: ${error instanceof Error ? error.message : String(error)}\n`);
	process.exit(1);
};

process.title = "omo";

const asked = await runCli(process.argv.slice(2), {
	out: (text) => process.stdout.write(text),
	err: (text) => process.stderr.write(text),
	cwd: process.cwd(),
	data: dataDir(),
	shell: process.env.SHELL,
	tty: process.stdout.isTTY,
});
if ("exit" in asked) {
	process.exitCode = asked.exit;
	await new Promise<void>((done) => process.stdout.write("", () => done()));
	process.exit(asked.exit);
}

// The interface and all it reads are loaded only now, so a command, such as the completion a shell runs at its start,
// does not wait for them.
const [{ RecordError }, { createRuntime }, { createSession, openWorkspace }, { adoptMoved, findMoved, setAside }, { surveyFolder, tooMuch }, { askMoved, askToSetAside, askWhichFolder, screenOf, startTui }] =
	await Promise.all([import("./ledger.ts"), import("./models.ts"), import("./session.ts"), import("./store.ts"), import("./room.ts"), import("./tui.ts")]);

/** The folder named, or the one omo is started in; one with a lot in it is surveyed first, to ask before reading it. */
const root = await (async () => {
	let folder = resolve(asked.open ?? ".");
	for (;;) {
		const survey = surveyFolder(folder, dataDir());
		if (!tooMuch(survey)) return folder;
		const chosen = await askWhichFolder(survey);
		if (chosen === undefined) process.exit(0);
		if (chosen === folder) return folder;
		folder = chosen;
	}
})().catch(fail);

// A folder omo has not seen may be one it knew elsewhere, moved here: its history goes on here if the person says so.
try {
	const moved = findMoved(root, dataDir());
	if (moved && (await askMoved(moved))) adoptMoved(root, dataDir(), moved.key);
} catch (error) {
	if (!(error instanceof RecordError)) fail(error);
}

/** The folder opened; a record omo cannot read is set aside first if the person says so. */
async function open(): Promise<Workspace> {
	try {
		return await openWorkspace({ root, data: dataDir() });
	} catch (error) {
		if (!(error instanceof RecordError)) throw error;
		if (!(await askToSetAside(error.message))) process.exit(0);
		setAside(dataDir());
		return openWorkspace({ root, data: dataDir() });
	}
}

const runtime = await createRuntime({ dir: configDir() }).catch(fail);
for (const problem of runtime.problems) process.stderr.write(dim(`${problem}\n`));
for (;;) {
	const workspace = await open().catch(fail);
	for (const notice of workspace.notices) process.stderr.write(dim(`${notice}\n`));
	const session = (() => {
		try {
			return createSession({ workspace, runtime, configDir: configDir() });
		} catch (error) {
			return fail(error);
		}
	})();
	// Switching screens starts the TUI again on the same session, so nothing under way in the folder is lost.
	type Next = "quit" | "reopen" | Screen;
	let next: Next = screenOf(readConfig());
	while (next === "fullscreen" || next === "inline") {
		const screen: Screen = next;
		next = await new Promise<Next>((done) =>
			startTui({ session, screen, onQuit: () => done("quit"), onReopen: () => done("reopen"), onSwitch: (to) => done(to) }),
		);
	}
	await session.dispose();
	if (next === "quit") process.exit(0);
}
