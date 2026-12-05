// The terminal interface: pi-tui's editor with command completion, omo's theme, selectors and message boxes, and
// omo's path list, passages and status line on top.
// Every string shown is a fixed label, the person's own words, verbatim source text, or the title of a question put to
// the person, which a model may write in the person's own terms (labels.ts) and which only asks. The guide's tool calls
// are shown by what they did, in fixed words, and the sources they look at, never by what the model wrote in them; its
// judgement of a note is shown as the passages it points at, for the person to keep or reject one by one.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import {
	type Component,
	Container,
	Editor,
	getCapabilities,
	getNativeClipboard,
	hyperlink,
	Image,
	Loader,
	Markdown,
	matchesKey,
	ProcessTerminal,
	SelectList,
	Spacer,
	type Terminal,
	Text,
	truncateToWidth,
	type TUI,
	TuiAltScreen,
	TuiMainScreen,
	isViewportTUI,
	ScrollView,
	VStack,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { createAuth } from "./auth.ts";
import { exportRecord as exportVault } from "./export.ts";
import { droppedFiles, escapePath, type FileSpan, fileSpans, replaceFiles } from "./media.ts";
import { Border, ChoiceSelector, ModelSelector, openInBrowser, ThinkingSelector, UserMessage, VerdictSelector } from "./components.ts";
import { dataDir, readConfig, updateConfig } from "./config.ts";
import type { Scope } from "./choices.ts";
import {
	CommandCompletion,
	exactLevel,
	exactModel,
	modelId,
	modelLabel,
	scopeLabel,
	scopeLevels,
	scopeModel,
	scopeThinking,
	slashCommands,
	splitScope,
	TASK_SHORT,
	thinkingOf,
} from "./commands.ts";
import { type Approve, type Judgement, TASKS, type Task, type TaskRun } from "./guide.ts";
import { type Ref, refKey } from "./units.ts";
import { formulaImage, inlineFormulas, type Piece, splitFormulas, subSup } from "./math.ts";
import type { ChatModel, ThinkingLevel } from "./models.ts";
import { forgetNote, forgetQueries, owners, rewriteRecord, type Visit } from "./ledger.ts";
import type { JudgementItem, PathItem, Session } from "./session.ts";
import type { LabelRequest, Labels } from "./labels.ts";
import type { Survey } from "./room.ts";
import { deleteAside, deleteFolder, deleteStore, deleteUnused, type FolderInfo, formatBytes, listFolders, type Moved, setAside, storeBytes, viewStore } from "./store.ts";
import { createTheme, keyHint, type Paint, themeMode } from "./theme.ts";
export { queryTree } from "./view.ts";
import { firstLine, groupPlaces, inlineMarkdown, isMarkdown, label, mark, origin, type Place, placeOf, placeOfRead, PLAIN, pageDrawn, pageImage, queryTree, recordLine, textFragmentLink, viewableImage } from "./view.ts";

/** What plain text typed at the prompt is taken as. Shift+tab cycles through these. */
const INPUTS = ["query", "note", "source"] as const;
type InputMode = (typeof INPUTS)[number];
const INPUT_HINT: Record<InputMode, string> = {
	query: "query",
	note: "note · type, or drop a photo, PDF or recording",
	source: "source · a web address, or drop a file",
};

/** Source lines with their line numbers in a gutter, as an editor shows a file. For local text files. */
const numbered = (lines: string[], start: number, gutter: Paint): Component => ({
	render(width) {
		const digits = String(start + lines.length - 1).length;
		const room = Math.max(1, width - digits - 3);
		return lines.flatMap((line, i) => {
			const wrapped = wrapTextWithAnsi(line.replaceAll("\t", "    "), room);
			return (wrapped.length ? wrapped : [""]).map(
				(part, at) => ` ${gutter(at === 0 ? String(start + i).padStart(digits) : " ".repeat(digits))}  ${part}`,
			);
		});
	},
	invalidate() {},
});

/** Another component's lines behind a bar: verbatim text whose line numbers would mean nothing to the reader. */
const quoted = (inner: Component, bar: Paint): Component => ({
	render: (width) => inner.render(Math.max(1, width - 2)).map((line) => ` ${bar("┃")}${line}`),
	invalidate: () => inner.invalidate(),
});

/** An image drawn in the terminal, kept so that it can be sent to the terminal again. */
type Picture = (png: Uint8Array, size?: ConstructorParameters<typeof Image>[3]) => Image;

/** A grey that reads on a dark and on a light terminal, whose own background colour is not known. */
const FORMULA_COLOR = "#9e9e9e";
/** Lines of text one ex stands for, with half as much again so that indices in a tall formula stay readable. */
const ROWS_PER_EX = 1.5 / 2.2;

/** A formula set on its own lines: as it stands in the source until its image is drawn, and for good where the terminal shows no images. */
class Formula implements Component {
	private shown: Component;
	private drawn = false;
	constructor(piece: Extract<Piece, { kind: "formula" }>, tui: TUI, picture: Picture) {
		this.shown = new Text(piece.source, 1, 0);
		if (!getCapabilities().images) return;
		void formulaImage(piece.tex, FORMULA_COLOR)
			.then((image) => {
				if (!image) return;
				const rows = Math.max(1, Math.round(image.heightEx * ROWS_PER_EX));
				this.shown = picture(image.png, { maxHeightCells: rows, maxWidthCells: 200 });
				this.drawn = true;
				tui.requestRender();
			})
			.catch(() => {});
	}
	render(width: number): string[] {
		// The image starts where the text around it starts, one column in.
		return this.drawn ? this.shown.render(width - 1).map((line) => ` ${line}`) : this.shown.render(width);
	}
	invalidate(): void {
		this.shown.invalidate();
	}
}

/** The prompt with what it takes written into its top edge. */
class LabelledEditor extends Editor {
	label = "";
	protected override renderTopBorder(width: number, hiddenLineCount: number): string {
		// A label too long for the terminal is cut, not dropped: the mode must stay named.
		if (!this.label || width < 12) return super.renderTopBorder(width, hiddenLineCount);
		const label = ` ${truncateToWidth(this.label, width - 6)} `;
		return this.borderColor(`──${label}${"─".repeat(width - visibleWidth(label) - 2)}`);
	}
}

/** One line: settings on the left, the keys that apply now on the right. The keys win the space; the settings are cut. */
class StatusLine implements Component {
	left = "";
	right = "";
	render(width: number): string[] {
		const right = truncateToWidth(this.right, Math.max(0, width - 2));
		const room = width - visibleWidth(right) - 3;
		const left = room > 0 ? truncateToWidth(` ${this.left}`, room) : "";
		return [`${left}${" ".repeat(Math.max(1, width - visibleWidth(left) - visibleWidth(right) - 1))}${right}`];
	}
	invalidate(): void {}
}

/**
 * How omo is drawn. fullscreen: in the terminal's alternate screen, where omo owns a scrolling view of the whole
 * record, passages and pages included, under a fixed header and above a fixed prompt. inline: in the terminal's own
 * scrollback, which keeps what scrolled off as it was drawn and cannot draw it again.
 */
export type Screen = "fullscreen" | "inline";
/** config.json's screen, fullscreen unless it says inline. */
export const screenOf = (config: { screen?: string }): Screen => (config.screen === "inline" ? "inline" : "fullscreen");

interface TuiOptions {
	session: Session;
	onQuit(): void;
	/** Called after the screen is put away when the store changed under the open folder: open it again. */
	onReopen?(): void;
	/** Called after the screen is put away when the person picks the other screen: start again on it. */
	onSwitch?(screen: Screen): void;
	/** By default config.json's. */
	screen?: Screen;
	/** The terminal to draw on. Defaults to the process's own. */
	terminal?: Terminal;
}

interface Tui {
	tui: TUI;
	/** Resolves when nothing is under way. */
	idle(): Promise<void>;
}

/** Text cut in the middle to fit, so both ends of a path stay readable; marked "...", as pi-tui marks a cut. */
const middleCut = (text: string, max: number): string => {
	if (text.length <= max) return text;
	if (max < 5) return "";
	const head = Math.ceil((max - 3) / 2);
	return `${text.slice(0, head)}...${text.slice(text.length - (max - 3 - head))}`;
};

/**
 * The way to a detour on one line: each query cut to a fair share of the width, a short one giving what it does not
 * need to the others, so every step stays in view.
 */
export function trailLine(texts: string[], max: number): string {
	const sep = " › ";
	const lines = texts.map((t) => t.split("\n")[0] ?? "");
	if (lines.join(sep).length <= max) return lines.join(sep);
	const share = new Map<number, number>();
	let budget = max - sep.length * (lines.length - 1);
	const order = lines.map((l, i) => [l.length, i]).sort((a, b) => a[0] - b[0]);
	for (const [n, [length, i]] of order.entries()) {
		const fair = Math.floor(budget / (order.length - n));
		share.set(i, Math.min(length, fair));
		budget -= share.get(i)!;
	}
	return lines.map((l, i) => (l.length > share.get(i)! ? `${l.slice(0, Math.max(0, share.get(i)! - 3))}...` : l)).join(sep);
}

/** The first line of a text, at most 60 characters, for a row in a list. */
const short = (text: string) => {
	const line = text.split("\n")[0] ?? "";
	return line.length > 60 ? `${line.slice(0, 57)}...` : line;
};

/** A recorded time's day where the person is, as YYYY-MM-DD. */
const day = (at: string) => new Date(at).toLocaleDateString("sv");

/** How many of the folder's latest queries are shown when it opens; the rest are under /history. */
const RECENT_QUERIES = 10;

/** One line of text worked out for the width it is drawn at. */
const oneLine = (line: (width: number) => string): Component => ({
	render: (width) => [truncateToWidth(` ${line(width)}`, width)],
	invalidate() {},
});

/** A path under the home folder written from ~. */
const tilde = (path: string) => (path === homedir() || path.startsWith(homedir() + sep) ? `~${path.slice(homedir().length)}` : path);

/**
 * Before a folder is opened, when the record cannot be read: says why and asks whether to set it aside and start a
 * new one. Resolves true to go on.
 */
export function askToSetAside(problem: string, terminal: Terminal = new ProcessTerminal()): Promise<boolean> {
	const theme = createTheme(themeMode(readConfig().theme));
	const tui = new TuiMainScreen(terminal);
	return new Promise((resolve) => {
		const answer = (go: boolean) => {
			tui.stop();
			resolve(go);
		};
		tui.addChild(new Text(theme.dim(problem), 1, 0));
		const choose = new ChoiceSelector({
			title: "Set it aside and start a new record? Nothing is deleted.",
			choices: ["Set aside", "Quit"],
			theme,
			cancel: "quit",
			onSelect: (_, index) => answer(index === 0),
			onCancel: () => answer(false),
		});
		tui.addChild(choose);
		tui.setFocus(choose);
		tui.start();
	});
}

/** Before the folder opens: whether it is a folder omo knew elsewhere, moved here, whose history goes on here. */
export function askMoved(moved: Moved, terminal: Terminal = new ProcessTerminal()): Promise<boolean> {
	const theme = createTheme(themeMode(readConfig().theme));
	const tui = new TuiMainScreen(terminal);
	return new Promise((resolve) => {
		const answer = (go: boolean) => {
			tui.stop();
			resolve(go);
		};
		const was = moved.root ? tilde(moved.root) : "a folder whose path omo did not keep";
		const history = moved.queries ? `its history (${count(moved.queries, "query", "queries")}) goes on here` : "its copies are used here";
		tui.addChild(new Text(theme.dim(`${count(moved.found, "file")} of ${count(moved.files, "file")} here were in ${was}, which is gone.`), 1, 0));
		const choose = new ChoiceSelector({
			title: `Is this that folder, moved? If so, ${history}.`,
			choices: ["Yes, it moved here", "No, this is another folder"],
			theme,
			cancel: "no",
			onSelect: (_, index) => answer(index === 0),
			onCancel: () => answer(false),
		});
		tui.addChild(choose);
		tui.setFocus(choose);
		tui.start();
	});
}

const count = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

/** A survey's numbers on one line: how much there is to read, and how many of the files are PDFs and images. */
function surveyLine(p: { files: number; bytes: number; pdfs: number; images: number; more: boolean }): string {
	const plus = p.more ? "+" : "";
	const kinds = [...(p.pdfs ? [count(p.pdfs, "PDF")] : []), ...(p.images ? [count(p.images, "image")] : [])];
	return `${p.files.toLocaleString("en-US")}${plus} ${p.files === 1 && !plus ? "file" : "files"}${kinds.length ? ` (${kinds.join(", ")})` : ""} · ${formatBytes(p.bytes)}${plus}`;
}

/**
 * Before reading a folder with more in it than sources usually are: what there is to read and where, and the folders
 * inside it that hold the most PDFs, to open instead. Gives the folder to open, or nothing to quit.
 */
export function askWhichFolder(survey: Survey, terminal: Terminal = new ProcessTerminal()): Promise<string | undefined> {
	const theme = createTheme(themeMode(readConfig().theme));
	const tui = new TuiMainScreen(terminal);
	const where = tilde(survey.root);
	const shown = survey.parts.slice(0, 6);
	const instead = survey.sources;
	const width = Math.min(28, Math.max(...shown.map((p) => (p.name || "(its own files)").length)));
	const lines = [
		`${where} has more to read than a folder of sources usually does:`,
		`  ${surveyLine(survey)}`,
		...shown.map((p) => `  ${(p.name || "(its own files)").slice(0, width).padEnd(width)}  ${surveyLine(p)}`),
		...(survey.parts.length > shown.length ? [`  and ${count(survey.parts.length - shown.length, "more folder")}`] : []),
		"omo keeps a text copy of every file it reads.",
		...(instead.length ? ["", "The folders holding the most PDFs are offered first."] : []),
	];
	const choices = [...instead.map((f) => `Open ${f.path} instead (${count(f.pdfs, "PDF")})`), `Read all of ${where}`, "Quit"];
	return new Promise((resolve) => {
		const answer = (folder: string | undefined) => {
			tui.stop();
			resolve(folder);
		};
		for (const line of lines) tui.addChild(new Text(theme.dim(line), 1, 0));
		const choose = new ChoiceSelector({
			title: "Which folder should omo read?",
			choices,
			theme,
			cancel: "quit",
			onSelect: (_, index) =>
				answer(index < instead.length ? join(survey.root, instead[index].path) : index === instead.length ? survey.root : undefined),
			onCancel: () => answer(undefined),
		});
		tui.addChild(choose);
		tui.setFocus(choose);
		tui.start();
	});
}

export function startTui(options: TuiOptions): Tui {
	const { session } = options;
	const { root, room, ledger, understanding, catalog } = session.workspace;
	const theme = createTheme(themeMode(readConfig().theme));
	const { markdown, dim, bold: strong } = theme;

	const terminal = options.terminal ?? new ProcessTerminal();
	const screen = options.screen ?? screenOf(readConfig());
	// pi-tui writes a crash log here when a line is wider than the terminal.
	const logs = join(dataDir(), "logs");
	const tui: TUI =
		screen === "fullscreen"
			? new TuiAltScreen(terminal, undefined, logs, { mouse: true, wheelScrollLines: "auto", openUrl: openInBrowser })
			: new TuiMainScreen(terminal, undefined, logs);
	const log = new Container();
	const listHolder = new Container();
	const statusHolder = new Container();
	const editorHolder = new Container();
	const editor = new LabelledEditor(tui, theme.editor, { paddingX: 1 });
	const commands = slashCommands(session);
	editor.setAutocompleteProvider(new CommandCompletion(commands, root));
	const status = new StatusLine();

	const folder = tilde(root);
	terminal.setTitle(`omo · ${folder}`);
	const count = session.workspace.sources;
	const header = oneLine((width) => {
		const rest = ` · ${count} ${count === 1 ? "source" : "sources"}`;
		return dim(`omo · ${middleCut(folder, width - 2 - visibleWidth(`omo · ${rest}`))}${rest}`);
	});
	// Fullscreen redraws a resized screen from a clear one, and Ghostty's clear throws away the images sent to it, which
	// pi-tui then only places again: drawn anew, every image is sent again.
	const pictures = new Set<Image>();
	const picture: Picture = (png, size) => {
		const image = new Image(Buffer.from(png).toString("base64"), "image/png", { fallbackColor: dim }, size);
		pictures.add(image);
		return image;
	};
	let size = "";
	const resent = (inner: Component): Component => ({
		render(width) {
			const now = `${terminal.columns}x${terminal.rows}`;
			if (size && now !== size) for (const image of pictures) image.invalidate();
			size = now;
			return inner.render(width);
		},
		invalidate: () => inner.invalidate(),
	});
	if (isViewportTUI(tui)) {
		// Fullscreen: the header stays at the top and the prompt at the bottom; the record scrolls between them.
		const bottom = new Container();
		for (const part of [listHolder, statusHolder, editorHolder, status]) bottom.addChild(part);
		tui.setLayoutRoot(
			new VStack([
				{ component: header, basis: "auto" },
				{ component: new ScrollView(resent(log), { follow: "end", primary: true }), basis: 0, grow: 1, minSize: 1 },
				{ component: bottom, basis: "auto", shrink: 1, minSize: 1 },
			]),
		);
	} else {
		for (const part of [header, log, listHolder, statusHolder, editorHolder, status]) tui.addChild(part);
	}
	editorHolder.addChild(editor);
	tui.setFocus(editor);

	let mode: InputMode = "query";
	const inputColor: Record<InputMode, Paint> = { query: dim, note: markdown.heading, source: markdown.link };
	// How many passages the last map found, for saying why nothing is offered.
	let found = 0;
	let list: SelectList | undefined;
	/** The paths on the list now, and the one read last from it. */
	let shown: PathItem[] = [];
	let lastRead: PathItem | undefined;
	// Whether the keyboard is on the prompt (true) or on the path list.
	let onPrompt = true;
	let running: Promise<void> | undefined;
	let loader: Loader | undefined;

	const modelName = (task: Task) => {
		const thinking = thinkingOf(session, task);
		return thinking === "off" ? modelId(session, task) : `${modelId(session, task)}:${thinking}`;
	};
	/**
	 * The one line under the prompt: outside sources, what the guide has cost, each task's model, and the keys that
	 * apply. When it does not fit, the model names are cut first; /model shows them.
	 */
	const showSettings = () => {
		const cost = session.usage().cost;
		status.left = dim(
			[
				`outside ${session.outside ? "on" : "off"}`,
				...(cost > 0 ? [`$${cost.toFixed(3)}`] : []),
				// Tasks on the same model are named together, and the task names are left out when all are.
				...(() => {
					const byModel = Map.groupBy(TASKS, modelName);
					if (byModel.size === 1) return [...byModel.keys()];
					return [...byModel].map(([model, tasks]) => `${tasks.map((t) => TASK_SHORT[t]).join(", ")} ${model}`);
				})(),
			].join(" · "),
		);
		const hint = (key: string, description: string) => keyHint(theme, key, description);
		const keys = approving
			? [hint("ctrl+c", "stop")]
			: running
			? [hint("esc", "stop")]
			: onPrompt
				? [hint("shift+tab", "mode"), ...(list ? [hint("↓", "paths")] : [])]
				: [hint("enter", "read"), hint("tab", "I know this"), hint("esc", "prompt")];
		status.right = keys.join(dim(" · "));
		// The prompt's border shows the mode in its colour and names it.
		editor.borderColor = inputColor[mode];
		editor.label = mode === "note" && about ? `note on ${label(room, about.passage)}` : INPUT_HINT[mode];
	};

	/** Sets a new entry off from the one before it; the first sits right under the header. */
	const entry = () => {
		if (log.children.length) log.addChild(new Spacer(1));
	};

	const say = (text: string) => {
		statusHolder.clear();
		statusHolder.addChild(new Text(dim(text), 1, 0));
		tui.requestRender();
	};

	/**
	 * The passage as it is put on screen: its origin as a link, then the source itself. A local text file is shown
	 * with its line numbers, a web page behind a bar, a PDF page as the page itself.
	 */
	/**
	 * Pages of the record drawn after the screen is up, latest first, so a long record opens at once. Each shows its
	 * text until its page is drawn.
	 */
	const toDraw: (() => void)[] = [];
	let drawing = false;
	const drawLater = (job: () => void) => {
		toDraw.push(job);
		if (drawing) return;
		drawing = true;
		const next = () => {
			const job = toDraw.pop();
			if (!job || closed) {
				drawing = false;
				return;
			}
			job();
			setImmediate(next);
		};
		setImmediate(next);
	};
	/** Set once the screen is put away: nothing more is drawn. */
	let closed = false;

	function passageView(item: PathItem, later = false): Component[] {
		const p = item.passage;
		const from = origin(room, p);
		if (from.kind === "text") {
			const header = new Text(strong(hyperlink(label(room, p), `${from.href}#L${p.startLine}`)), 1, 0);
			// Shown as written, in the terminal's own text colour: code is not coloured. Markdown's emphasis is drawn.
			const lines = p.text.split("\n");
			return [header, numbered(isMarkdown(p.file) ? lines.map((line) => inlineMarkdown(line, markdown)) : lines, p.startLine, dim)];
		}
		if (from.kind === "web") {
			const header = new Text(strong(hyperlink(from.label, textFragmentLink(from.url, p.text))), 1, 0);
			// Formulas on their own lines are drawn; the text around them is formatted, with short formulas in Unicode.
			const body = new Container();
			for (const piece of splitFormulas(p.text)) {
				if (piece.kind === "text" && piece.text.trim() === "") continue;
				if (body.children.length) body.addChild(new Spacer(1));
				body.addChild(piece.kind === "formula" ? new Formula(piece, tui, picture) : new Markdown(inlineFormulas(subSup(piece.text)), 1, 0, markdown));
			}
			return [header, quoted(body, markdown.quoteBorder)];
		}
		const header = new Text(strong(hyperlink(from.label, from.href)), 1, 0);
		// An image source is shown as itself: the text the guide searched was read from it by a model.
		if (from.kind === "image") {
			const png = getCapabilities().images ? viewableImage(from.file) : undefined;
			return png ? [header, picture(png)] : [header];
		}
		// PDF text loses formulas and layout, so show the page itself where the terminal can; the header opens the page.
		const text = quoted(new Text(p.text, 1, 0), markdown.quoteBorder);
		if (!getCapabilities().images) return [header, text];
		const shown = { ...p, ref: item.ref };
		const page = (): Component => {
			try {
				const { png } = pageImage(room, shown, from);
				// As wide as the terminal: pi-tui's own limit is 60 columns.
				return picture(png, { maxWidthCells: Number.MAX_SAFE_INTEGER });
			} catch {
				return text;
			}
		};
		if (!later || pageDrawn(room, shown)) return [header, page()];
		const holder = new Container();
		holder.addChild(text);
		drawLater(() => {
			holder.clear();
			holder.addChild(page());
			tui.requestRender();
		});
		return [header, holder];
	}

	function showPaths(passages: PathItem[]): void {
		listHolder.clear();
		list = undefined;
		shown = passages;
		if (passages.length === 0) {
			// Kept in the history, under the query it answers; after passages, set off from the last one.
			if (found) log.addChild(new Spacer(1));
			log.addChild(new Text(dim(found === 0 ? "no paths found" : "you have read every passage found · write a note on what you understood"), 1, 0));
			onPrompt = true;
			tui.setFocus(editor);
			showSettings();
			return;
		}
		// On a detour, a second mark: ↩ on a passage also on the way back.
		const detour = passages.some((p) => p.back);
		const marks = (p: PathItem) => `${mark(understanding, p)}${detour ? (p.back ? "↩" : " ") : ""}`;
		const made = new SelectList(
			passages.map((p, i) => ({ value: String(i), label: `${marks(p)} ${label(room, p.passage)}`, description: isMarkdown(p.passage.file) ? inlineMarkdown(firstLine(p.passage), PLAIN) : firstLine(p.passage) })),
			Math.min(passages.length, 10),
			theme.selectList,
			// Wide enough for the origin of every path; the first line of the passage takes what is left.
			{ minPrimaryColumnWidth: 24, maxPrimaryColumnWidth: 56 },
		);
		made.onSelect = (item) => {
			const passage = passages[Number(item.value)];
			lastRead = passage;
			log.addChild(new Spacer(1));
			for (const part of passageView(passage)) log.addChild(part);
			// Reading a passage can open the ones that needed it, or finish a detour.
			const before = ledger.currentQuery()?.id;
			goOn(before, session.read(passage.ref));
			tui.requestRender();
		};
		made.onCancel = () => {
			onPrompt = true;
			tui.setFocus(editor);
			showSettings();
			tui.requestRender();
		};
		list = made;
		listHolder.addChild(new Spacer(1));
		// On a detour, the way it is on: the query it began from, through each detour, to this one.
		const trail = ledger.trail(ledger.currentQuery()?.id);
		if (trail.length > 1) {
			listHolder.addChild(oneLine((width) => dim(trailLine(trail.map((q) => q.text), width - 2))));
		}
		listHolder.addChild(new Border(dim));
		listHolder.addChild(made);
		statusHolder.clear();
		onPrompt = false;
		tui.setFocus(made);
		showSettings();
	}

	/**
	 * Shows what is offered after a step under the query before. When the step closed a detour, says where it went
	 * back to first; left: how the detour ended.
	 */
	function goOn(before: string | undefined, paths: PathItem[], left = "done"): void {
		const now = ledger.currentQuery();
		const from = ledger.query(before);
		if (from && now && now.id !== from.id) {
			log.addChild(new Spacer(1));
			log.addChild(new Text(dim(`back to: ${short(now.text)} · ${short(from.text)} ${left}`), 1, 0));
			found = ledger.pathsOf(now.id).length;
		}
		showPaths(paths);
	}

	/** Runs one piece of work with the loader showing, one at a time. */
	function run(message: string, work: () => Promise<void>): void {
		if (running) return;
		statusHolder.clear();
		loader = new Loader(tui, markdown.heading, dim, message);
		statusHolder.addChild(loader);
		loader.start();
		running = work()
			.catch((error) => say(`error: ${error instanceof Error ? error.message : String(error)}`))
			.finally(() => {
				loader?.stop();
				if (loader && statusHolder.children.includes(loader)) statusHolder.clear();
				loader = undefined;
				running = undefined;
				showSettings();
				tui.requestRender();
			});
		showSettings();
		tui.requestRender();
	}
	// The guide's tool calls under the query or note, one line per tool in a task: the sources it looked at, grouped,
	// and how often it ran; marked when all its calls are done, or when one failed. Transcribing shows none: it reads
	// only the files given.
	// Each tool by what it did, in fixed words; a tool not named here shows its own name.
	const TOOL_WORDS: Record<string, string> = {
		ls: "listed",
		find: "looked for files in",
		grep: "searched",
		read: "read",
		search_map: "checked your record",
		search_outside: "searched the web",
		add_outside: "added",
		assume_reader: "weighed what you know",
		offer_paths: "chose paths:",
		judge_claim: "matched your note:",
	};
	// A task's last tool may be called again when a call is refused; only how its last call went is shown.
	const finishing = new Set(["offer_paths", "judge_claim", "give_transcript"]);
	type ToolLine = { line: Text; name: string; wheres: string[]; calls: number; running: Set<string>; failed: boolean };
	let toolLines = new Map<string, ToolLine>();
	const callTool = new Map<string, ToolLine>();
	const drawTool = (t: ToolLine) => {
		const last = finishing.has(t.name);
		const where =
			t.name === "read"
				? groupPlaces(t.wheres.map((w) => placeOfRead(room, w))).join("; ")
				: last
					? (t.wheres.at(-1) ?? "")
					: [...new Set(t.wheres.filter((w) => w !== "."))].join(", ");
		const mark = t.running.size ? "·" : t.failed ? "✗" : "✓";
		const times = t.calls > 1 && t.name !== "read" && !last ? `×${t.calls}` : "";
		t.line.setText(dim([`${mark} ${TOOL_WORDS[t.name] ?? t.name}`, where, times].filter(Boolean).join(" ")));
	};
	session.subscribe((event) => {
		if (event.type === "task_start") {
			toolLines = new Map();
			return;
		}
		if (event.type === "retry") {
			loader?.setMessage(`retrying in ${Math.round(event.delayMs / 1000)} s (${event.attempt}/${event.max})`);
		} else if (event.type === "tool_limit") {
			log.addChild(new Text(dim("tool limit reached"), 1, 0));
		} else if (event.type === "tool" && event.task !== "transcribe") {
			let tool = toolLines.get(event.name);
			if (!tool) {
				tool = { line: new Text("", 1, 0), name: event.name, wheres: [], calls: 0, running: new Set(), failed: false };
				toolLines.set(event.name, tool);
				log.addChild(tool.line);
			}
			tool.calls++;
			if (event.where) tool.wheres.push(event.where);
			tool.running.add(event.id);
			callTool.set(event.id, tool);
			drawTool(tool);
		} else if (event.type === "tool_end") {
			const tool = callTool.get(event.id);
			if (!tool) return;
			tool.running.delete(event.id);
			tool.failed = finishing.has(tool.name) ? event.error : tool.failed || event.error;
			callTool.delete(event.id);
			drawTool(tool);
		} else return;
		tui.requestRender();
	});

	const stopped = (run: TaskRun<unknown> | undefined) => run?.outcome.kind === "none" && run.outcome.stopped !== undefined;
	/** Says how a task that gave no answer ended; false when it offers nothing new. */
	const answered = (run: TaskRun<unknown> | undefined) => {
		if (run?.outcome.kind === "failed") say(`error: ${run.outcome.error}`);
		else if (run?.outcome.kind === "cancelled") say("stopped");
		else {
			if (stopped(run)) log.addChild(new Text(dim("no answer"), 1, 0));
			return true;
		}
		return false;
	};

	const search = (query: string) =>
		run("searching", async () => {
			listHolder.clear();
			list = undefined;
			lastRead = undefined;
			about = undefined;
			const searching = session.search(query);
			// The query is recorded as the search starts, so whether it is a detour is known before the guide works.
			const from = ledger.trail(ledger.currentQuery()?.id).at(-2);
			if (from) log.addChild(new Text(dim(`a detour from: ${short(from.text)} · /back returns`), 1, 0));
			const { run: task, paths, added, queryId } = await searching;
			if (!answered(task)) {
				// A detour that failed or was stopped goes back to its query's list.
				if (paths.length) goOn(queryId, paths, "left unfinished");
				return;
			}
			// Sources the guide brought in from outside for this query, each with the search service that returned it.
			if (added.length) log.addChild(new Text(dim(`added ${added.map((a) => `${new URL(a.url).hostname} (${a.provider})`).join(" · ")}`), 1, 0));
			found = task?.outcome.kind === "done" ? task.outcome.value.paths.length : 0;
			const back = paths.some((p) => p.back) ? ` · ↩ also on the way back` : "";
			if (found && ledger.currentQuery()?.id === queryId) log.addChild(new Text(dim(`${found} ${found === 1 ? "passage" : "passages"} found · ${paths.length} to read now${back}`), 1, 0));
			goOn(queryId, paths, found ? "done" : "found nothing");
		});

	/** The transcription now in the prompt for the person to check; kept with the note they make of it. */
	let checking: { id: string; text: string } | undefined;
	/** While the person is asked about a judgement: esc then rejects it instead of stopping the task. */
	let approving = false;
	/** How the person's verdict reads in the history. */
	const verdictLine = (kept: number, of: number) => (kept === of ? "accepted" : kept === 0 ? "rejected" : `accepted ${kept} of ${of}`);
	/** What a judgement says of a note, in fixed words: its heading in the history, its rows, and what keeping does. */
	// The rows' words here are shown until the notes model writes them in the note's own terms (labels.ts).
	const KINDS = [
		{ of: "supports", heading: "says the same as your note", agree: "says the same", disagree: "doesn't say the same", kept: "Agreeing it matches your note: it counts as understood." },
		{ of: "opposes", heading: "says otherwise than your note", agree: "says otherwise", disagree: "doesn't say otherwise", kept: "Agreeing it contradicts your note: it comes back for you to reread." },
		{ of: "missing", heading: "your note leaves out", agree: "you left this out", disagree: "not needed here", kept: "Agreeing your note leaves it out: it is offered to you next." },
	] as const;
	/**
	 * A judgement's passages put in the history, verbatim, under what it says of the note. Returns one row per passage
	 * for the person to agree with or not (fixed words for each, the passage's place and its first words), what agreeing
	 * does for each kind, and the passages' text by heading, for a label.
	 */
	const showJudgement = (j: Judgement) => {
		const rows: { ref: Ref; row: { agree: string; disagree: string }; rest: string }[] = [];
		const after: string[] = [];
		const groups: LabelRequest["groups"] = [];
		for (const kind of KINDS) {
			const items = j[kind.of].flatMap((ref) => {
				const passage = catalog.passage(ref);
				return passage ? [{ ref, passage, first: false }] : [];
			});
			if (!items.length) continue;
			log.addChild(new Spacer(1));
			log.addChild(new Text(markdown.heading(kind.heading), 1, 0));
			for (const item of items) {
				for (const part of passageView(item)) log.addChild(part);
				// The first words as read: without the marks Markdown puts round emphasis, code and headings.
				const first = firstLine(item.passage).replace(/\*\*|__|`|^#+\s*/g, "");
				const rest = ` · ${label(room, item.passage)} · “${first}”`;
				rows.push({ ref: item.ref, row: { agree: kind.agree + rest, disagree: kind.disagree + rest }, rest });
			}
			after.push(kind.kept);
			groups.push({ heading: kind.heading, texts: items.map((i) => i.passage.text) });
		}
		after.push("Disagreeing changes nothing.");
		return { rows, after, groups };
	};
	/** Puts the labels written for a question in place of its fixed words, those that came. */
	const relabel = (question: VerdictSelector, labels: Labels, rows: { rest: string }[]) => {
		if (labels.title) question.setTitle(labels.title);
		if (labels.rows) question.setRows(labels.rows.map((w, i) => ({ agree: w.agree + rows[i].rest, disagree: w.disagree + rows[i].rest })));
		tui.requestRender();
	};
	/** The note being judged, shown again above the question about it. */
	let judging = "";
	/**
	 * The guide's judgement of a note, put to the person where the prompt is: every passage kept unless they reject it,
	 * esc rejecting them all. The question has a fixed title until a label in the note's own terms is written. Stopping
	 * the task takes the question away.
	 */
	const approve: Approve = (judgement, signal) =>
		new Promise<Ref[]>((resolve) => {
			const { rows, after, groups } = showJudgement(judgement);
			const answer = (rejected: boolean[]) => {
				if (!approving) return;
				approving = false;
				signal.removeEventListener("abort", stopped);
				restore();
				log.addChild(new Spacer(1));
				log.addChild(new Text(dim(verdictLine(rejected.filter((r) => !r).length, rows.length)), 1, 0));
				loader?.setMessage("checking");
				resolve(rows.filter((_, i) => rejected[i]).map((r) => r.ref));
			};
			const all = () => rows.map(() => true);
			const stopped = () => answer(all());
			approving = true;
			showSettings();
			signal.addEventListener("abort", stopped, { once: true });
			loader?.setMessage("waiting for you");
			const question = new VerdictSelector({
				title: "Do these passages match your note?",
				rows: rows.map((r) => r.row),
				before: [`Your note: ${judging.replace(/\s+/g, " ")}`],
				after,
				cancel: "disagree with all",
				theme,
				onConfirm: answer,
				onCancel: () => answer(all()),
			});
			show(question);
			void session.labels({ note: judging, groups }).then((labels) => {
				if (approving) relabel(question, labels, rows);
			});
		});

	/** The passage a note being written is about: one the person says they know, or the one they just read. */
	let about: PathItem | undefined;
	// Only what the person keeps of a judgement changes what is offered next.
	/** Writes a note and has it judged; given a note already in the record, has that one judged. */
	const note = (text: string, recorded?: string) =>
		run("checking", async () => {
			listHolder.clear();
			list = undefined;
			const from = checking;
			checking = undefined;
			const on = about;
			about = undefined;
			judging = text;
			const before = ledger.currentQuery()?.id;
			const { run: task, paths } = recorded ? await session.check(recorded, { approve }) : await session.note(text, { approve, from, about: on?.ref });
			if (!answered(task)) return;
			const judged = task?.outcome.kind === "done" ? task.outcome.value : undefined;
			if (judged && judged.supports.length + judged.opposes.length + judged.missing.length === 0) {
				log.addChild(new Text(dim("nothing to check this note against"), 1, 0));
			}
			goOn(before, paths);
		});

	/** /judgements: the judged notes of this folder, latest first; one picked shows its passages again to change what is kept. */
	function judgementsCommand(): void {
		const items = session.judgements();
		if (!items.length) return say("no judged notes yet");
		const count = (j: JudgementItem) => j.supports.length + j.opposes.length + j.missing.length;
		const stands = (j: JudgementItem) => (j.rejects ? verdictLine(count(j) - j.rejects.length, count(j)) : "open");
		const choices = items.map((j) => `${day(j.at)} · ${stands(j)} · ${short(j.note)}`);
		show(new ChoiceSelector({ title: "Judged notes", choices, theme, onSelect: (_, index) => judgementDialog(items[index]), onCancel: restore }));
	}

	/** A judged note picked in /judgements: change the answer to its judgement, or delete the note with it. */
	function judgementDialog(j: JudgementItem): void {
		const choices: [string, () => void][] = [
			["Change your answer", () => reviseJudgement(j)],
			[
				"Delete the note and its judgement",
				() =>
					confirmDelete(`your note "${short(j.note)}"`, () => {
						const note = ledger.events.find((e) => e.kind === "judged" && e.id === j.id);
						if (note?.kind === "judged") rewriteRecord(session.workspace.data, forgetNote(ledger.events, note.note));
						quit(options.onReopen ?? options.onQuit);
					}),
			],
		];
		show(new ChoiceSelector({ title: short(j.note), choices: choices.map(([c]) => c), theme, cancel: "back", onSelect: (_, i) => choices[i][1](), onCancel: judgementsCommand }));
	}

	/**
	 * One query of the folder's history, in short: the passages read, by source and each once, the notes in full, each
	 * judgement's answer. Reads between two notes are grouped together.
	 */
	function showVisit(v: Visit): void {
		entry();
		log.addChild(new Text(dim(`── ${day(v.at)} · ${ledger.trail(v.query.id).map((q) => q.text).join(" › ")}`), 1, 0));
		let reads: Place[] = [];
		const showReads = () => {
			for (const group of groupPlaces(reads)) log.addChild(new Text(dim(`read ${group}`), 1, 0));
			reads = [];
		};
		for (const e of v.entries) {
			if (e.kind === "read") {
				const passage = catalog.passage(e.path);
				if (passage) reads.push(placeOf(room, passage));
				continue;
			}
			showReads();
			if (e.kind === "note") log.addChild(new Text(`✎ ${e.text}`, 1, 0));
			else {
				const count = e.supports.length + e.opposes.length + e.missing.length;
				const verdict = ledger.verdictOf(e.id);
				log.addChild(new Text(dim(`judgement ${verdict ? verdictLine(count - verdict.rejects.length, count) : "open"}`), 1, 0));
			}
		}
		showReads();
	}

	/**
	 * The passage read last in this folder, as a note typed next is about it: none once a query not typed before
	 * followed it, as a new search leaves nothing just read. Going back to a query keeps it.
	 */
	function readLast(): PathItem | undefined {
		const here = new Set(ledger.history().map((v) => v.query.id));
		const seen = new Set<string>();
		let last: Ref | undefined;
		for (const e of ledger.events) {
			if (e.kind === "query" && e.folder === ledger.folder) {
				if (!seen.has(e.id)) last = undefined;
				seen.add(e.id);
			} else if (e.kind === "read" && e.query && here.has(e.query)) last = e.path;
		}
		const passage = last && catalog.passage(last);
		return last && passage ? { ref: last, passage, first: false } : undefined;
	}

	/**
	 * Fullscreen: the folder's whole record as it happened. Each query under the way it was on, every passage read as
	 * it was shown, every note in full, and each judgement's answer.
	 */
	function showRecord(): void {
		const here = new Set(ledger.history().map((v) => v.query.id));
		const seen = new Set<string>();
		let current: string | undefined;
		for (const e of ledger.events) {
			if (e.kind === "query") {
				if (e.folder !== ledger.folder || e.id === current) continue;
				current = e.id;
				entry();
				// A query met before is one gone back to: from a detour, with /back, or from /history.
				if (seen.has(e.id)) log.addChild(new Text(dim(`back to: ${e.text}`), 1, 0));
				else log.addChild(new Text(dim(`── ${day(e.at)} · ${ledger.trail(e.id).map((q) => q.text).join(" › ")}`), 1, 0));
				seen.add(e.id);
				continue;
			}
			if ((e.kind !== "read" && e.kind !== "note" && e.kind !== "judged") || !e.query || !here.has(e.query)) continue;
			if (e.kind === "read") {
				const passage = catalog.passage(e.path);
				if (!passage) continue;
				log.addChild(new Spacer(1));
				for (const part of passageView({ ref: e.path, passage, first: false }, true)) log.addChild(part);
			} else if (e.kind === "note") {
				log.addChild(new Spacer(1));
				log.addChild(new UserMessage(`✎ ${e.text}`, theme));
			} else {
				const count = e.supports.length + e.opposes.length + e.missing.length;
				const verdict = ledger.verdictOf(e.id);
				log.addChild(new Text(dim(`judgement ${verdict ? verdictLine(count - verdict.rejects.length, count) : "open"}`), 1, 0));
			}
		}
	}

	/**
	 * /history: every query of this folder as a tree, each detour under the query it was typed on the way to; latest
	 * first at every level. Picking one shows it and takes it up again.
	 */
	function historyCommand(): void {
		const visits = queryTree(ledger.history());
		if (!visits.length) return say("no queries yet");
		const count = (v: Visit, kind: "read" | "note") => v.entries.filter((e) => e.kind === kind).length;
		const choices = visits.map(({ visit: v, depth }) => {
			const notes = count(v, "note");
			const left = session.left(v.query.id);
			const branch = depth ? `${"  ".repeat(depth - 1)}↳ ` : "";
			return `${day(v.at)} · ${branch}${short(v.query.text)} · ${count(v, "read")} read, ${notes} ${notes === 1 ? "note" : "notes"}${left ? ` · ${left} to read` : ""}`;
		}).map((line, i) => (visits[i].visit.query.id === ledger.currentQuery()?.id ? `${line} · now` : line));
		show(
			new ChoiceSelector({
				title: "History",
				choices,
				theme,
				cancel: "back",
				onSelect: (_, index) => queryDialog(visits[index].visit),
				onCancel: restore,
			}),
		);
	}

	/** A query picked in /history: take it up again, or delete it with the detours made from it. */
	function queryDialog(v: Visit): void {
		const detours = ledger.history().filter((d) => d.query.id !== v.query.id && ledger.trail(d.query.id).some((q) => q.id === v.query.id));
		const ids = new Set([v.query.id, ...detours.map((d) => d.query.id)]);
		const what = detours.length ? `this query and its ${detours.length === 1 ? "detour" : `${detours.length} detours`}` : "this query";
		const choices: [string, () => void][] = [
			[
				"Continue it",
				() => {
					restore();
					showVisit(v);
					found = ledger.pathsOf(v.query.id).length;
					showPaths(session.resume(v.query.id));
				},
			],
			[
				`Delete ${what}, with what was read and written under ${detours.length ? "them" : "it"}`,
				() =>
					confirmDelete(`${what}: "${short(v.query.text)}"`, () => {
						rewriteRecord(session.workspace.data, forgetQueries(ids));
						quit(options.onReopen ?? options.onQuit);
					}),
			],
		];
		show(new ChoiceSelector({ title: short(v.query.text), choices: choices.map(([c]) => c), theme, cancel: "back", onSelect: (_, i) => choices[i][1](), onCancel: historyCommand }));
	}

	/** Asks before deleting from the record for good. */
	function confirmDelete(what: string, then: () => void): void {
		show(
			new ChoiceSelector({
				title: `Delete ${what}? It goes from your record for good, with what it showed you understand.`,
				choices: ["Cancel", "Delete"],
				theme,
				onSelect: (_, index) => (index === 1 ? then() : restore()),
				onCancel: restore,
			}),
		);
	}

	function reviseJudgement(j: JudgementItem): void {
		entry();
		log.addChild(new UserMessage(`✎ ${j.note}`, theme));
		const { rows, after, groups } = showJudgement(j);
		const was = new Set((j.rejects ?? []).map(refKey));
		const question = new VerdictSelector({
				title: "Change your answer?",
				rows: rows.map((r) => r.row),
				rejected: rows.map((r) => was.has(refKey(r.ref))),
				after,
				cancel: "keep",
				theme,
				onConfirm: (rejected) => {
					const before = ledger.currentQuery()?.id;
					const paths = session.revise(j.id, rows.filter((_, i) => rejected[i]).map((r) => r.ref));
					restore();
					log.addChild(new Spacer(1));
					log.addChild(new Text(dim(`now ${verdictLine(rejected.filter((r) => !r).length, rows.length)}`), 1, 0));
					goOn(before, paths);
				},
				onCancel: restore,
			});
		show(question);
		void session.labels({ note: j.note, groups }).then((labels) => {
			// The rows' words only: the title stays a question about changing the answer.
			if (labels.rows) relabel(question, { rows: labels.rows }, rows);
		});
	}

	/**
	 * A note naming files, as a terminal pastes a dropped one: each file's name is replaced by what was read in it,
	 * the words around them kept, and the whole is put back in the prompt, where enter keeps it as the note.
	 */
	const transcribe = (text: string, spans: FileSpan[]) =>
		run("transcribing", async () => {
			const { run: task, transcription } = await session.transcribe(spans.map((s) => s.path));
			if (!answered(task) || !transcription) return;
			const composed = replaceFiles(text, spans, transcription.texts);
			checking = { id: transcription.id, text: composed };
			editor.setText(composed);
			say("check the transcript, then enter");
		});

	/** Files added as sources, one after another. */
	const addFiles = (files: string[]) =>
		run("adding", async () => {
			for (const file of files) {
				const { rel, run: task } = await session.addFile(file);
				if (task && !answered(task)) return;
				say(`added ${rel}`);
			}
		});

	/** Puts a dialog where the prompt is, until restore brings the prompt back. */
	const show = (component: Component) => {
		editorHolder.clear();
		editorHolder.addChild(component);
		tui.setFocus(component);
		tui.requestRender();
	};
	const restore = () => {
		editorHolder.clear();
		editorHolder.addChild(editor);
		onPrompt = true;
		tui.setFocus(editor);
		showSettings();
		tui.requestRender();
	};
	const auth = createAuth({ tui, theme, session, show, restore, say });

	/** What a setting is now for the scope; for every task, each task's where they differ. */
	const now = (scope: Scope, of: (task: Task) => string) => {
		if (scope !== "all") return of(scope);
		const each = TASKS.map(of);
		return new Set(each).size === 1 ? each[0] : TASKS.map((task, i) => `${TASK_SHORT[task]} ${each[i]}`).join(" · ");
	};
	const taskModel = (task: Task) => modelId(session, task);
	/** The line under a selector's title saying which tasks it sets. */
	const forScope = (scope: Scope) => `for ${scopeLabel(scope)}`;

	/** Which tasks a choice applies to, each with what it is now. Esc goes back to the prompt. */
	function chooseScope(title: string, of: (task: Task) => string, next: (scope: Scope) => void): void {
		const scopes: Scope[] = ["all", ...TASKS];
		const choices = scopes.map((scope) => `${scopeLabel(scope)} · ${now(scope, of)}`);
		show(new ChoiceSelector({ title, choices, theme, onSelect: (_, index) => next(scopes[index]), onCancel: restore }));
	}

	/** The model selector, in place of the prompt until a model is chosen, its search started with what was typed. */
	function chooseModel(scope: Scope, search?: string): void {
		show(
			new ModelSelector({
				models: session.runtime.available(),
				current: scopeModel(session, scope),
				search,
				note: forScope(scope),
				theme,
				onSelect: (model) => applyModel(scope, model),
				onCancel: restore,
			}),
		);
	}

	/** A new model may offer other levels, so its thinking selector follows at once; esc there keeps the level. */
	function applyModel(scope: Scope, model: ChatModel): void {
		session.setModel(scope, model);
		say(`model for ${scopeLabel(scope)}: ${modelLabel(session, model)}`);
		if (scopeLevels(session, scope).length > 1) {
			showSettings();
			chooseThinking(scope);
		} else restore();
	}

	/** The thinking selector, with the levels the scope's model offers. */
	function chooseThinking(scope: Scope): void {
		const levels = scopeLevels(session, scope);
		if (levels.length <= 1) {
			restore();
			return say(scopeModel(session, scope) ? `${now(scope, taskModel)} has no thinking levels` : "no model: /login");
		}
		show(
			new ThinkingSelector({
				levels,
				current: scopeThinking(session, scope),
				note: forScope(scope),
				theme,
				onSelect: (level) => applyThinking(scope, level),
				onCancel: restore,
			}),
		);
	}

	function applyThinking(scope: Scope, level: ThinkingLevel): void {
		session.setThinking(scope, level);
		restore();
		say(`thinking for ${scopeLabel(scope)}: ${level}`);
	}

	/** /model [task] [model]: a model named exactly is applied at once; anything else opens the selector searching for it. */
	function modelCommand(argument: string): void {
		if (!argument) return chooseScope("Model", taskModel, (scope) => chooseModel(scope));
		const { scope, term } = splitScope(argument);
		const model = term ? exactModel(term, session.runtime.available()) : undefined;
		if (model) applyModel(scope, model);
		else chooseModel(scope, term || undefined);
	}

	/** /thinking [task] [level]: a level the model offers is applied at once; otherwise say which it offers. */
	function thinkingCommand(argument: string): void {
		if (!argument) return chooseScope("Thinking level", (task) => thinkingOf(session, task), chooseThinking);
		const { scope, term } = splitScope(argument);
		const levels = scopeLevels(session, scope);
		const level = exactLevel(term, levels);
		if (level) applyThinking(scope, level);
		else if (!term || levels.length <= 1) chooseThinking(scope);
		else say(`no level "${term}" for ${scopeLabel(scope)}; try ${levels.join(", ")}`);
	}

	/** Words left in the prompt, kept in the folder's part of the store until it opens again. */
	const draftFile = join(room.stateDir, "draft.json");
	function keepDraft(): void {
		const text = editor.getText();
		if (text.trim()) writeFileSync(draftFile, JSON.stringify({ text, mode }), { mode: 0o600 });
		else rmSync(draftFile, { force: true });
	}
	function readDraft(): { text: string; mode: InputMode } | undefined {
		try {
			const draft = JSON.parse(readFileSync(draftFile, "utf8")) as { text?: unknown; mode?: unknown };
			rmSync(draftFile, { force: true });
			const mode = INPUTS.find((m) => m === draft.mode) ?? "query";
			return typeof draft.text === "string" && draft.text.trim() ? { text: draft.text, mode } : undefined;
		} catch {
			return undefined;
		}
	}

	function quit(then = options.onQuit): void {
		loader?.stop();
		closed = true;
		keepDraft();
		if (screen === "fullscreen") {
			// The terminal is left as it was before omo, as a pager leaves it: the record is in omo, not the scrollback.
			tui.stop({ preserveScreen: true });
		} else {
			// Only the history stays in the terminal: the prompt, its menu, the path list and the status line go.
			for (const holder of [listHolder, statusHolder, editorHolder]) holder.clear();
			tui.removeChild(status);
			tui.renderNow();
			tui.stop();
		}
		terminal.setTitle("");
		then();
	}

	/**
	 * /export: the whole record as an Obsidian vault at the place given, or the one used last, or ~/omo-export. The
	 * place is remembered.
	 */
	function exportRecord(place: string): void {
		// A folder dropped on the prompt comes quoted or with its spaces escaped.
		const typed = place.replace(/^(['"])(.*)\1$/, "$2").replace(/\\ /g, " ");
		const expandHome = (p: string) => (p === "~" || p.startsWith("~/") ? homedir() + p.slice(1) : p);
		const to = resolve(expandHome(typed || readConfig().exportTo || join(homedir(), "omo-export")));
		try {
			const done = exportVault({ data: session.workspace.data, to, open: session.workspace });
			updateConfig((config) => {
				config.exportTo = to;
			});
			const n = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
			say(`exported to ${hyperlink(tilde(done.dir), pathToFileURL(done.dir).href)} · ${[n(done.folders, "folder"), n(done.sources, "source"), n(done.passages, "passage"), n(done.queries, "query", "queries"), n(done.notes, "note"), n(done.images, "page image")].join(", ")}`);
		} catch (error) {
			say(`could not export: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	/** /data: what omo keeps and where, then what can be done with it. Deleting asks again. */
	function dataCommand(): void {
		const dir = session.workspace.data;
		const store = viewStore(dir);
		const asideBytes = store.aside.reduce((sum, a) => sum + a.bytes, 0);
		const lines = [
			`data: ${tilde(dir)} · counting…`,
			`record: ${ledger.events.length - 1} entries since ${store.record?.started ? day(store.record.started) : ""} · ${formatBytes(store.record?.bytes ?? 0)}`,
			...(store.aside.length ? [`set aside: ${store.aside.length} ${store.aside.length === 1 ? "record" : "records"} · ${formatBytes(asideBytes)}`] : []),
			"sign-ins and settings live elsewhere",
		];
		log.addChild(new Spacer(1));
		const texts = lines.map((line) => new Text(dim(line), 1, 0));
		for (const text of texts) log.addChild(text);
		void storeBytes(dir).then((bytes) => {
			texts[0].setText(dim(`data: ${tilde(dir)} · ${formatBytes(bytes)}`));
			tui.requestRender();
		});
		const reopen = () => quit(options.onReopen ?? options.onQuit);
		const confirm = (what: string, then: () => void) =>
			show(
				new ChoiceSelector({
					title: `Delete ${what}? This cannot be undone.`,
					choices: ["Cancel", "Delete"],
					theme,
					onSelect: (_, index) => (index === 1 ? then() : restore()),
					onCancel: restore,
				}),
			);
		const action = (label: string, then: () => void): [string, () => void][] => [[label, then]];
		const actions: [string, () => void][] = [
			...action("Folders: see and delete what is kept of each", () => foldersDialog()),
			...action(`Export your whole record as an Obsidian vault (/export [folder])`, () => {
				restore();
				exportRecord("");
			}),
			// An empty record has nothing to set aside.
			...(ledger.events.length > 1
				? action("Start a new record (this one is set aside)", () => {
						setAside(dir);
						reopen();
					})
				: []),
			...(store.aside.length
				? action(`Delete set-aside records (${formatBytes(asideBytes)})`, () =>
						confirm("set-aside records", () => {
							deleteAside(dir);
							restore();
							say("deleted set-aside records");
						}),
					)
				: []),
			...action("Delete copies nothing uses (old page images, unused web pages and note files)", () => {
				restore();
				void deleteUnused(dir).then((bytes) => say(`deleted copies nothing used · ${formatBytes(bytes)} freed`));
			}),
			...action("Delete all data", () =>
				confirm("all data", () => {
					deleteStore(dir);
					reopen();
				}),
			),
		];
		/** Every folder the store knows; one picked offers to delete its history, or everything kept of it. */
		const foldersDialog = () => {
			restore();
			const counting = new Text(dim("counting what each folder keeps…"), 1, 0);
			log.addChild(counting);
			tui.requestRender();
			const folders = listFolders(dir, ledger.events);
			void Promise.all(folders.map((f) => storeBytes(join(dir, "folders", f.key)))).then((sizes) => {
				log.removeChild(counting);
				const here = basename(room.stateDir);
				const n = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
				const choices = folders.map((f, i) => {
					const where = f.root ? tilde(f.root) : `a folder whose path is not known (${f.key})`;
					const what = [n(f.queries, "query", "queries"), `${f.reads} read`, n(f.notes, "note")].join(", ");
					const state = f.key === here ? " · open now" : f.root && !f.exists ? " · gone" : "";
					return `${where}${state} · ${what}${f.used ? ` · ${day(f.used)}` : ""}${f.copies ? ` · ${formatBytes(sizes[i])}` : ""}`;
				});
				show(
					new ChoiceSelector({
						title: "Folders, the one used last first",
						choices,
						theme,
						cancel: "back",
						onSelect: (_, index) => folderDialog(folders[index], sizes[index]),
						onCancel: restore,
					}),
				);
			});
		};
		const folderDialog = (f: FolderInfo, bytes: number) => {
			const name = f.root ? tilde(f.root) : "this folder";
			// What it understood counts in every folder, so deleting it is felt everywhere.
			const done = (what: string, removed: number) => {
				log.addChild(new Text(dim(`deleted ${what} of ${name} · ${removed} ${removed === 1 ? "entry" : "entries"} of the record`), 1, 0));
				reopen();
			};
			const choices: [string, () => void][] = [
				...(f.queries + f.reads + f.notes > 0
					? action("Delete its history: its queries, what was read and written in it, and what that showed you understand", () =>
							confirm(`the history of ${name}`, () => done("the history", deleteFolder(dir, f.key, "history"))),
						)
					: []),
				...action(`Delete its history and its copies${f.copies ? ` (${formatBytes(bytes)})` : ""}`, () =>
					confirm(`everything kept of ${name}`, () => done("everything kept", deleteFolder(dir, f.key, "all"))),
				),
			];
			show(new ChoiceSelector({ title: name, choices: choices.map(([label]) => label), theme, cancel: "back", onSelect: (_, index) => choices[index][1](), onCancel: foldersDialog }));
		};
		show(new ChoiceSelector({ title: "Data", choices: actions.map(([label]) => label), theme, cancel: "back", onSelect: (_, index) => actions[index][1](), onCancel: restore }));
	}

	editor.onSubmit = (raw) => {
		const value = raw.trim();
		if (running) return;
		editor.setText("");
		if (value) editor.addToHistory(value);
		const [command] = value.split(/\s+/);
		const argument = value.slice(command.length).trim();
		// A dropped file arrives as its path, which would otherwise read as a command.
		const anyFile = () => true;
		const startsWithFile = fileSpans(value, existsSync, anyFile)[0]?.start === 0;
		const writeNote = (text: string) => {
			entry();
			log.addChild(new UserMessage(`✎ ${text}`, theme));
			const spans = fileSpans(text, existsSync);
			if (spans.length) transcribe(text, spans);
			else note(text);
		};
		const addSource = (input: string) => {
			const files = droppedFiles(input, existsSync, anyFile);
			if (files) return addFiles(files);
			run("fetching", async () => {
				await session.add(input);
				say("added");
			});
		};
		if (!value.startsWith("/") || startsWithFile) {
			if (value === "") {
				// Nothing typed, nothing done: ↑ brings back what was typed before.
			} else if (mode === "note") {
				writeNote(value);
			} else if (mode === "source") {
				addSource(value);
			} else if (startsWithFile) {
				say("drop files in note or source mode (shift+tab)");
			} else {
				entry();
				log.addChild(new UserMessage(value, theme));
				search(value);
			}
		} else if (command === "/quit") {
			quit();
		} else if (command === "/data" && !running) {
			dataCommand();
		} else if (command === "/history" && !running) {
			historyCommand();
		} else if ((command === "/fullscreen" || command === "/inline") && !argument && !running) {
			const want: Screen = command === "/fullscreen" ? "fullscreen" : "inline";
			updateConfig((config) => {
				config.screen = want;
			});
			if (want === screen) return say(`already ${want}`);
			if (!options.onSwitch) return say(`${want} from the next start`);
			const onSwitch = options.onSwitch;
			quit(() => onSwitch(want));
		} else if (command === "/export" && !running) {
			exportRecord(argument);
		} else if (command === "/check" && !running) {
			const left = session.unchecked();
			if (!left) return say("every note is checked");
			entry();
			log.addChild(new UserMessage(`✎ ${left.text}`, theme));
			note(left.text, left.id);
		} else if (command === "/back" && !running) {
			const from = ledger.currentQuery();
			if (!from?.parent) return say("not on a detour");
			entry();
			const paths = session.back();
			log.addChild(new Text(dim(`back to: ${short(ledger.currentQuery()?.text ?? "")} · ${short(from.text)} left unfinished`), 1, 0));
			found = ledger.pathsOf(ledger.currentQuery()?.id).length;
			showPaths(paths);
		} else if (command === "/judgements" && !running) {
			judgementsCommand();
		} else if (command === "/record") {
			say(recordLine(ledger, understanding));
		} else if (command === "/note" && argument) {
			writeNote(argument);
		} else if (command === "/outside" && (argument === "on" || argument === "off")) {
			session.setOutside(argument === "on");
			showSettings();
			const web = argument === "on" && !session.runtime.status("brave") ? " · no Brave Search key, so not the web at large: /login brave" : "";
			say(`outside sources ${argument}${web}`);
		} else if (command === "/add" && argument) {
			addSource(argument);
		} else if (command === "/login") {
			auth.login(argument || undefined);
		} else if (command === "/logout" && !argument) {
			void auth.logout();
		} else if (command === "/model") {
			modelCommand(argument);
		} else if (command === "/thinking") {
			thinkingCommand(argument);
		} else {
			say(`unknown command · ${commands.map((c) => `/${c.name}${c.argumentHint ? ` ${c.argumentHint}` : ""}`).join(", ")}`);
		}
		tui.requestRender();
	};

	tui.addInputListener((data) => {
		if (matchesKey(data, "ctrl+c") || (matchesKey(data, "ctrl+d") && editor.getText() === "")) {
			if (running) session.abort();
			else quit();
			return { consume: true };
		}
		if (matchesKey(data, "shift+tab") && editorHolder.children.includes(editor)) {
			mode = INPUTS[(INPUTS.indexOf(mode) + 1) % INPUTS.length];
			about = undefined;
			showSettings();
			tui.requestRender();
			return { consume: true };
		}
		if (matchesKey(data, "escape") && running && !approving) {
			session.abort();
			return { consume: true };
		}
		if (matchesKey(data, "ctrl+v") && onPrompt && editorHolder.children.includes(editor)) {
			void paste();
			return { consume: true };
		}
		// On the path list, tab starts a note on the passage selected: the person says they already know it.
		if (matchesKey(data, "tab") && list && !onPrompt && !running && editorHolder.children.includes(editor)) {
			const selected = list.getSelectedItem();
			about = selected ? shown[Number(selected.value)] : undefined;
			mode = "note";
			onPrompt = true;
			tui.setFocus(editor);
			showSettings();
			tui.requestRender();
			return { consume: true };
		}
		// On the path list, typing or dropping a file starts a note about what was just read, unless a source is being added.
		if (list && !onPrompt && !running && editorHolder.children.includes(editor) && (data.startsWith("\x1b[200~") || /^[^\x00-\x1f\x7f]$/u.test(data))) {
			if (mode === "query") mode = "note";
			if (mode === "note") about = lastRead;
			onPrompt = true;
			tui.setFocus(editor);
			showSettings();
			return undefined;
		}
		// From an empty prompt, the down arrow goes back to the paths.
		if (matchesKey(data, "down") && list && onPrompt && editorHolder.children.includes(editor) && editor.getText() === "" && !running) {
			onPrompt = false;
			tui.setFocus(list);
			showSettings();
			tui.requestRender();
			return { consume: true };
		}
		return undefined;
	});

	/**
	 * Ctrl+V: copied files are put in the prompt as their paths, as a terminal pastes a dropped file; a copied image is
	 * kept in the store and put in as its path; copied text as it is.
	 */
	async function paste(): Promise<void> {
		const clipboard = getNativeClipboard();
		try {
			const files = await clipboard?.getFilePaths?.();
			if (files?.length) return insert(files.map(escapePath).join(" "));
			const image = await clipboard?.getImage();
			if (image) {
				const dir = join(room.data, "pasted");
				mkdirSync(dir, { recursive: true, mode: 0o700 });
				const file = join(dir, `${createHash("sha256").update(image).digest("hex").slice(0, 16)}.png`);
				writeFileSync(file, image, { mode: 0o600 });
				return insert(escapePath(file));
			}
			const text = await clipboard?.getText();
			if (text) insert(text);
		} catch (error) {
			say(`error: could not read the clipboard: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	const insert = (text: string) => {
		const before = editor.getText();
		editor.insertTextAtCursor(before && !/\s$/.test(before) ? ` ${text}` : text);
		tui.requestRender();
	};

	// The folder opens with its record, and the paths of the last query still to read. Fullscreen holds the whole
	// record as it was read; inline, the terminal keeps it, so only the latest queries are given, in short.
	const visits = ledger.history();
	if (screen === "fullscreen") showRecord();
	else {
		const earlier = visits.length - RECENT_QUERIES;
		if (earlier > 0) log.addChild(new Text(dim(`${earlier} earlier ${earlier === 1 ? "query" : "queries"} · /history`), 1, 0));
		for (const v of visits.slice(-RECENT_QUERIES)) showVisit(v);
	}
	// What was typed here before comes back with ↑, the latest first; words left in the prompt at quitting are put back.
	const who = owners(ledger.events);
	for (const [i, e] of ledger.events.entries()) if ((e.kind === "query" || e.kind === "note") && who[i]?.folder === ledger.folder) editor.addToHistory(e.text);
	const draft = readDraft();
	if (draft) {
		mode = draft.mode;
		editor.setText(draft.text);
	}
	const left = session.unchecked();
	if (left) log.addChild(new Text(dim(`your note "${short(left.text)}" was not checked · /check checks it now`), 1, 0));
	const open = visits.length ? session.offer() : [];
	// Continued where it was left: a note typed now is about what was read last.
	lastRead = readLast();
	if (open.length) {
		found = open.length;
		showPaths(open);
		onPrompt = true;
		tui.setFocus(editor);
	}
	showSettings();
	tui.start();
	return { tui, idle: async () => void (await running) };
}
