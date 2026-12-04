// A Session over pi-ai's faux provider: the real guide, tools and record, with model replies the test scripts.
// Nothing leaves the machine and no real sign-in is read.
import * as mupdf from "mupdf";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AuthContext, type JsonObject, fauxAssistantMessage, fauxProvider, fauxToolCall, InMemoryCredentialStore, type RegisterFauxProviderOptions } from "@earendil-works/pi-ai";
import type { Overrides } from "../src/choices.ts";
import type { Ref } from "../src/units.ts";
import { createRuntime } from "../src/models.ts";
import { createSession, openWorkspace, type SessionOptions, type Workspace } from "../src/session.ts";
import { fetchSource, pageToMarkdown } from "../src/web.ts";

export const temp = (name: string) => mkdtempSync(join(tmpdir(), `omo-${name}-`));

/** Keys from this object only: the real environment and files cannot leak in. */
export const env = (vars: Record<string, string> = {}): AuthContext => ({ env: async (name) => vars[name], fileExists: async () => false });

/** A runtime with only the faux provider ("faux", model "m" that can think) and no stored sign-in. */
export async function fauxRuntime(dir = temp("settings"), options: RegisterFauxProviderOptions = {}) {
	const runtime = await createRuntime({ dir, providers: [], authContext: env(), credentials: new InMemoryCredentialStore() });
	const faux = fauxProvider({ provider: "faux", models: [{ id: "m", reasoning: true, contextWindow: 200000 }], ...options });
	await runtime.setProvider(faux.provider);
	return { runtime, faux, dir };
}

/**
 * The sources tests read: Wikipedia articles at fixed revisions, turned into Markdown as omo adds a web page. Each is
 * fetched the first time it is needed and kept in the system's temporary folder, outside the repository.
 */
const ARTICLES = {
	"kirchhoff.md": ["Kirchhoff's_circuit_laws", 1386068490],
	"ohm.md": ["Ohm's_law", 1387779407],
	"series.md": ["Series_and_parallel_circuits", 1388510598],
	"voltage.md": ["Voltage", 1388599222],
} as const;
export type Article = keyof typeof ARTICLES;

const cached = (name: Article) => join(tmpdir(), "omo-test-sources", `${ARTICLES[name][1]}.md`);
for (const [name, [title, revision]] of Object.entries(ARTICLES)) {
	const file = cached(name as Article);
	if (existsSync(file)) continue;
	const url = `https://en.wikipedia.org/w/index.php?title=${encodeURIComponent(title)}&oldid=${revision}`;
	const markdown = await pageToMarkdown(new TextDecoder().decode((await fetchSource(url)).bytes), url);
	mkdirSync(join(tmpdir(), "omo-test-sources"), { recursive: true });
	// Written whole and renamed, so test files fetching at once never read half of one.
	writeFileSync(`${file}.${process.pid}`, markdown);
	renameSync(`${file}.${process.pid}`, file);
}

/** The articles in a folder. */
export function copyArticles(root: string): string {
	for (const name of Object.keys(ARTICLES) as Article[]) copyFileSync(cached(name), join(root, name));
	return root;
}

/**
 * A pointer at the paragraph of an article holding `from`, through the one holding `to`, found by its words so a
 * revision rendered a little differently still works.
 */
export function passage(name: Article, from: string, to = from) {
	const lines = readFileSync(cached(name), "utf8").split("\n");
	const line = (words: string) => {
		const found = lines.flatMap((text, i) => (text.includes(words) ? [i + 1] : []));
		if (found.length !== 1) throw new Error(`${name}: "${words}" is on ${found.length} lines`);
		return found[0];
	};
	return at(name, line(from), line(to));
}

type Pointer = { file: string; start_line: number; end_line: number };
/** Where a pointer is, as the guide is told it. */
export const where = (p: Pointer) => `${p.file}:${p.start_line}-${p.end_line}`;
/** Where a pointer is, as the screen shows it: one line as itself. */
export const shown = (p: Pointer) => `${p.file}:${p.start_line === p.end_line ? p.start_line : `${p.start_line}-${p.end_line}`}`;

/** The articles in a temporary folder, opened with a store of its own. */
export async function articleWorkspace(root = temp("root"), data = temp("data")): Promise<Workspace> {
	return openWorkspace({ root: copyArticles(root), data });
}

/** A session on the articles with the faux model for every task, retrying quickly. */
export async function fauxSession(o: {
	workspace?: Workspace;
	faux?: RegisterFauxProviderOptions;
	overrides?: Overrides;
} & Partial<Pick<SessionOptions, "outside" | "search" | "guide" | "configDir" | "labels">> = {}) {
	const made = await fauxRuntime(o.configDir, o.faux);
	const workspace = o.workspace ?? (await articleWorkspace());
	const session = createSession({
		workspace,
		runtime: made.runtime,
		configDir: made.dir,
		overrides: o.overrides ?? { model: "faux/m" },
		// Off unless a test turns it on, so no test searches the web.
		outside: "outside" in o ? o.outside : false,
		search: o.search,
		// Off unless a test turns it on, so a label never takes a scripted answer meant for a task.
		labels: o.labels ?? false,
		guide: { ...o.guide, policy: { retry: { enabled: true, maxRetries: 2, baseDelayMs: 1 }, ...o.guide?.policy } },
	});
	return { ...made, workspace, session };
}

/** The person accepting every judgement put to them. */
export const accept = async (): Promise<Ref[]> => [];

/** A pointer at lines of a file, as the guide writes it. */
export const at = (file: string, start: number, end = start) => ({ file, start_line: start, end_line: end });

/** What a scripted guide assumes about the reader before it maps. */
export const READER = { knows: [{ what: "Ohm's law", evidence: "assumed" }], lacks: [{ what: "Kirchhoff's laws", evidence: "assumed" }] };

/**
 * The calls that end a map, as the guide makes them: its assumptions about the reader, then offer_paths, which first
 * shows what the person would see first and records the map when called again. With no paths there is nothing to show.
 */
export const offer = (args: JsonObject): [name: string, args: JsonObject][] => [
	["assume_reader", READER],
	["offer_paths", args],
	...((args.paths as unknown[]).length ? [["offer_paths", args] as [string, JsonObject]] : []),
];

/** A map task's turn after the guide gave its assumptions and saw the first-screen preview: offer_paths records. */
export const MAPPING = { reader: { knows: [], lacks: [] }, previewed: true };

/** One model reply calling the given tools in order. */
export const calls = (...tools: [name: string, args: JsonObject][]) =>
	fauxAssistantMessage(tools.map(([name, args]) => fauxToolCall(name, args)), { stopReason: "toolUse" });

/** A folder holding one PDF whose page has a few lines of text. */
export function pdfFolder(): string {
	const doc = new mupdf.PDFDocument();
	const font = doc.addSimpleFont(new mupdf.Font("Times-Roman"));
	const lines = ["Ohm's law states that the current through a conductor", "is proportional to the voltage across it.", "V = I R"];
	const text = lines.map((line, i) => `BT /F1 14 Tf 72 ${720 - i * 20} Td (${line.replace(/'/g, "\\'")}) Tj ET`).join("\n");
	doc.insertPage(-1, doc.addPage([0, 0, 612, 792], 0, doc.addObject({ Font: { F1: font } }), text));
	const root = temp("pdf");
	writeFileSync(join(root, "ohm.pdf"), doc.saveToBuffer("").asUint8Array());
	return root;
}
