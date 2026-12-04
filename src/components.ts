// The dialogs and pieces of the terminal interface that are not omo's own reading views: selectors, the sign-in dialog,
// the person's messages and rules.
import { spawn } from "node:child_process";
import type { Api, AuthType, Model, ModelThinkingLevel } from "@earendil-works/pi-ai";
import {
	type Component,
	Container,
	type Focusable,
	fuzzyFilter,
	getKeybindings,
	getSelectPageIndex,
	hyperlink,
	Input,
	Markdown,
	replaceControlCharacters,
	SelectList,
	Spacer,
	Text,
	TruncatedText,
	type TUI,
} from "@earendil-works/pi-tui";
import { keyHint, type Paint, type Theme } from "./theme.ts";

/** A full-width rule. */
export class Border implements Component {
	private paint: Paint;
	constructor(paint: Paint) {
		this.paint = paint;
	}
	render(width: number): string[] {
		return [this.paint("─".repeat(Math.max(1, width)))];
	}
	invalidate(): void {}
}

/** The person's own words in the log: Markdown with theme.userMessage, padding 1 and 1. */
export class UserMessage extends Container {
	constructor(text: string, theme: Theme) {
		super();
		this.addChild(new Markdown(text, 1, 1, theme.markdown, theme.userMessage, { preserveOrderedListMarkers: true, preserveBackslashEscapes: true }));
	}
}

/** The first row of a window of `visible` rows over `count`, centred on `selected`. */
const windowStart = (selected: number, count: number, visible: number) => Math.max(0, Math.min(selected - Math.floor(visible / 2), count - visible));

/** A titled list of plain choices. */
export class ChoiceSelector extends Container {
	private choices: readonly string[];
	private theme: Theme;
	private list = new Container();
	private selected = 0;
	private onSelect: (choice: string, index: number) => void;
	private onCancel: () => void;

	/** cancel: what esc does, as the hint names it. */
	constructor(options: { title: string; choices: readonly string[]; theme: Theme; cancel?: string; onSelect(choice: string, index: number): void; onCancel(): void }) {
		super();
		const { theme } = options;
		this.choices = options.choices;
		this.theme = theme;
		this.onSelect = options.onSelect;
		this.onCancel = options.onCancel;
		this.addChild(new Border(theme.border));
		this.addChild(new Spacer(1));
		this.addChild(new Text(theme.accent(theme.bold(options.title)), 1, 0));
		this.addChild(new Spacer(1));
		this.addChild(this.list);
		this.addChild(new Spacer(1));
		this.addChild(new Text(`${keyHint(theme, "↑↓", "navigate")}  ${keyHint(theme, "enter", "select")}  ${keyHint(theme, "esc", options.cancel ?? "cancel")}`, 1, 0));
		this.addChild(new Spacer(1));
		this.addChild(new Border(theme.border));
		this.update();
	}

	private update(): void {
		const { theme, choices } = this;
		this.list.clear();
		const start = windowStart(this.selected, choices.length, 10);
		const end = Math.min(start + 10, choices.length);
		for (let i = start; i < end; i++) {
			const row = i === this.selected ? theme.accent(`→ ${choices[i]}`) : `  ${theme.text(choices[i] ?? "")}`;
			this.list.addChild(new Text(row, 1, 0));
		}
		if (start > 0 || end < choices.length) this.list.addChild(new Text(theme.muted(`  (${this.selected + 1}/${choices.length})`), 1, 0));
	}

	handleInput(data: string): void {
		const keys = getKeybindings();
		if (keys.matches(data, "tui.select.up")) {
			this.selected = Math.max(0, this.selected - 1);
			this.update();
		} else if (keys.matches(data, "tui.select.down")) {
			this.selected = Math.max(0, Math.min(this.choices.length - 1, this.selected + 1));
			this.update();
		} else if (keys.matches(data, "tui.select.confirm")) {
			const choice = this.choices[this.selected];
			if (choice !== undefined) this.onSelect(choice, this.selected);
		} else if (keys.matches(data, "tui.select.cancel")) {
			this.onCancel();
		}
	}
}

/**
 * The passages of a judgement, each agreed with (✓) or not (✗), the row saying in words which: space toggles the one
 * selected, enter confirms them all, esc does what `cancel` names. The title may be replaced once a better one is written (setTitle). Above the rows go
 * `before` (the person's note), below them `after` (what keeping does); rows are cut to the width, one line each.
 */
export class VerdictSelector extends Container {
	private rows: readonly { agree: string; disagree: string }[];
	private rejected: boolean[];
	private theme: Theme;
	private list = new Container();
	private heading: Text;
	private selected = 0;
	private onConfirm: (rejected: boolean[]) => void;
	private onCancel: () => void;

	constructor(options: {
		title: string;
		/** Each row as it reads agreed with and not. */
		rows: readonly { agree: string; disagree: string }[];
		rejected?: readonly boolean[];
		before?: readonly string[];
		after?: readonly string[];
		cancel: string;
		theme: Theme;
		onConfirm(rejected: boolean[]): void;
		onCancel(): void;
	}) {
		super();
		const { theme } = options;
		this.rows = options.rows;
		this.rejected = options.rows.map((_, i) => options.rejected?.[i] ?? false);
		this.theme = theme;
		this.onConfirm = options.onConfirm;
		this.onCancel = options.onCancel;
		this.heading = new Text("", 1, 0);
		this.setTitle(options.title);
		this.addChild(new Border(theme.border));
		this.addChild(new Spacer(1));
		for (const line of options.before ?? []) this.addChild(new TruncatedText(theme.muted(line), 1, 0));
		if (options.before?.length) this.addChild(new Spacer(1));
		this.addChild(this.heading);
		this.addChild(new Spacer(1));
		this.addChild(this.list);
		if (options.after?.length) this.addChild(new Spacer(1));
		for (const line of options.after ?? []) this.addChild(new Text(theme.muted(line), 1, 0));
		this.addChild(new Spacer(1));
		const hints = [keyHint(theme, "↑↓", "choose"), keyHint(theme, "space", "agree or disagree"), keyHint(theme, "enter", "done"), keyHint(theme, "esc", options.cancel)];
		this.addChild(new Text(hints.join("  "), 1, 0));
		this.addChild(new Spacer(1));
		this.addChild(new Border(theme.border));
		this.update();
	}

	/** New words for every row, in order; what each row has chosen stays. */
	setRows(rows: readonly { agree: string; disagree: string }[]): void {
		if (rows.length !== this.rows.length) return;
		this.rows = rows;
		this.update();
	}

	setTitle(title: string): void {
		this.heading.setText(this.theme.accent(this.theme.bold(title)));
	}

	private update(): void {
		const { theme, rows } = this;
		this.list.clear();
		const start = windowStart(this.selected, rows.length, 10);
		const end = Math.min(start + 10, rows.length);
		for (let i = start; i < end; i++) {
			const row = this.rejected[i] ? theme.muted(`✗ ${rows[i]?.disagree ?? ""}`) : `${theme.accent("✓")} ${rows[i]?.agree ?? ""}`;
			this.list.addChild(new TruncatedText(i === this.selected ? `${theme.accent("→")} ${row}` : `  ${row}`, 1, 0));
		}
		if (start > 0 || end < rows.length) this.list.addChild(new Text(theme.muted(`  (${this.selected + 1}/${rows.length})`), 1, 0));
	}

	handleInput(data: string): void {
		const keys = getKeybindings();
		if (keys.matches(data, "tui.select.up")) {
			this.selected = Math.max(0, this.selected - 1);
			this.update();
		} else if (keys.matches(data, "tui.select.down")) {
			this.selected = Math.min(this.rows.length - 1, this.selected + 1);
			this.update();
		} else if (data === " ") {
			this.rejected[this.selected] = !this.rejected[this.selected];
			this.update();
		} else if (keys.matches(data, "tui.select.confirm")) {
			this.onConfirm([...this.rejected]);
		} else if (keys.matches(data, "tui.select.cancel")) {
			this.onCancel();
		}
	}
}

/** One way to sign in to one provider. method is provider.auth.oauth or provider.auth.apiKey. */
export interface LoginOption {
	id: string;
	name: string;
	authType: AuthType;
	method?: { name: string; loginLabel?: string; login?: unknown };
	status?: { type: AuthType; source?: string };
	subscription?: boolean;
}

const authLabel = (type: AuthType, subscription: boolean | undefined) => (type === "api_key" ? "API key" : subscription ? "subscription" : "account");

/** Whether and how an option is signed in to, e.g. " ✓ configured". */
function statusText(option: LoginOption, theme: Theme): string {
	const { status } = option;
	if (!status) return theme.muted(" • not configured");
	if (status.type !== option.authType) return theme.muted(" • ") + theme.warning(`${authLabel(status.type, option.subscription)} configured`);
	const { source } = status;
	if (!source || source === "OAuth" || source === "stored credential") return theme.success(" ✓ configured");
	return theme.success(/^[A-Z][A-Z0-9_]*(?:, [A-Z][A-Z0-9_]*)*$/.test(source) ? ` ✓ env: ${source}` : ` ✓ ${source}`);
}

/** A searchable list: a search Input over rows, moved through with up/down and page keys. */
abstract class SearchList<T> extends Container implements Focusable {
	protected theme: Theme;
	protected search = new Input();
	protected list = new Container();
	protected all: readonly T[];
	protected shown: readonly T[];
	protected selected = 0;
	private page: number;
	private _focused = false;

	constructor(theme: Theme, all: readonly T[], page: number) {
		super();
		this.theme = theme;
		this.all = all;
		this.shown = all;
		this.page = page;
	}

	get focused(): boolean {
		return this._focused;
	}
	set focused(value: boolean) {
		this._focused = value;
		this.search.focused = value;
	}

	/** Puts text in the search with the cursor after it, as if typed. */
	protected prefill(text: string): void {
		this.search.setValue(text);
		this.search.handleInput("\x1b[F");
	}

	protected abstract searchText(item: T): string;
	protected abstract row(item: T, selected: boolean): string;
	protected abstract empty(): string;
	protected abstract choose(item: T): void;
	protected abstract cancel(): void;

	protected filter(query: string, selected: number): void {
		this.shown = query ? fuzzyFilter([...this.all], query, (item) => this.searchText(item)) : this.all;
		this.selected = Math.max(0, Math.min(selected, this.shown.length - 1));
		this.update();
	}

	protected update(): void {
		const { theme, shown } = this;
		this.list.clear();
		const start = windowStart(this.selected, shown.length, this.page);
		const end = Math.min(start + this.page, shown.length);
		for (let i = start; i < end; i++) this.list.addChild(new TruncatedText(this.row(shown[i] as T, i === this.selected), 1, 0));
		if (start > 0 || end < shown.length) this.list.addChild(new TruncatedText(theme.muted(`  (${this.selected + 1}/${shown.length})`), 1, 0));
		if (shown.length === 0) this.list.addChild(new TruncatedText(theme.muted(`  ${this.empty()}`), 1, 0));
	}

	handleInput(data: string): void {
		const keys = getKeybindings();
		const count = this.shown.length;
		const page = getSelectPageIndex(keys, data, this.selected, count, this.page);
		if (keys.matches(data, "tui.select.up")) {
			if (count === 0) return;
			this.selected = Math.max(0, this.selected - 1);
			this.update();
		} else if (keys.matches(data, "tui.select.down")) {
			if (count === 0) return;
			this.selected = Math.min(count - 1, this.selected + 1);
			this.update();
		} else if (page !== undefined) {
			if (count === 0) return;
			this.selected = page;
			this.update();
		} else if (keys.matches(data, "tui.select.confirm")) {
			const item = this.shown[this.selected];
			if (item !== undefined) this.choose(item);
		} else if (keys.matches(data, "tui.select.cancel")) {
			this.cancel();
		} else {
			const before = this.search.getValue();
			this.search.handleInput(data);
			const query = this.search.getValue();
			if (query !== before) this.searched(query);
		}
	}

	/** The search text changed. */
	protected searched(query: string): void {
		this.filter(query, this.selected);
	}
}

export class ProviderSelector extends SearchList<LoginOption> {
	private mode: "login" | "logout";
	private preferred: readonly string[];
	private labels: boolean;
	private onSelect: (option: LoginOption) => void;
	private onCancel: () => void;

	constructor(options: {
		mode: "login" | "logout";
		options: readonly LoginOption[];
		search?: string;
		preferred?: readonly string[];
		theme: Theme;
		onSelect(option: LoginOption): void;
		onCancel(): void;
	}) {
		super(options.theme, options.options, 8);
		const { theme } = options;
		this.mode = options.mode;
		this.preferred = options.preferred ?? [];
		this.labels = new Set(options.options.map((option) => option.authType)).size > 1;
		this.onSelect = options.onSelect;
		this.onCancel = options.onCancel;
		this.addChild(new Border(theme.border));
		this.addChild(new Spacer(1));
		const title = options.mode === "login" ? "Select provider to configure:" : "Select provider to sign out of:";
		this.addChild(new TruncatedText(theme.accent(theme.bold(title)), 1, 0));
		this.addChild(new Spacer(1));
		this.prefill(options.search ?? "");
		this.addChild(this.search);
		this.addChild(new Spacer(1));
		this.addChild(this.list);
		this.addChild(new Spacer(1));
		this.addChild(new Border(theme.border));
		this.filter(this.search.getValue(), 0);
	}

	protected searchText(option: LoginOption): string {
		return `${option.name} ${option.id} ${option.authType} ${option.method?.name ?? ""}`;
	}

	protected row(option: LoginOption, selected: boolean): string {
		const { theme } = this;
		const name = selected ? theme.accent("→ ") + theme.accent(option.name) : `  ${theme.text(option.name)}`;
		const preferred = this.preferred.includes(option.id) ? theme.muted(" ✦") : "";
		const label = this.labels ? theme.muted(` [${authLabel(option.authType, option.subscription)}]`) : "";
		return name + preferred + label + statusText(option, theme);
	}

	protected empty(): string {
		if (this.all.length > 0) return "No matching providers";
		return this.mode === "login" ? "No providers available" : "No stored sign-ins";
	}

	protected choose(option: LoginOption): void {
		this.onSelect(option);
	}

	protected cancel(): void {
		this.onCancel();
	}
}

/** The http or https URL `value` names, normalized, or undefined. Only web pages are opened. */
function webUrl(value: string): string | undefined {
	if (!URL.canParse(value)) return undefined;
	const url = new URL(value);
	return url.protocol === "https:" || url.protocol === "http:" ? url.href : undefined;
}

/** `url` as a link when it is a web address, else as text with control characters made visible. */
const link = (text: string, url: string) => {
	const target = webUrl(url);
	return target === undefined ? replaceControlCharacters(text) : hyperlink(text, target);
};

/** Best effort, detached, errors ignored: open (macOS), xdg-open (Linux), the URL handler (Windows). No shell runs. */
export function openInBrowser(url: string): void {
	const [command, args] =
		process.platform === "darwin" ? ["open", [url]] : process.platform === "win32" ? ["rundll32", ["url.dll,FileProtocolHandler", url]] : ["xdg-open", [url]];
	try {
		spawn(command, args, { stdio: "ignore", detached: true, cwd: "/" })
			.on("error", () => {})
			.unref();
	} catch {}
}

/** The sign-in dialog, in place of the prompt while a sign-in runs. */
export class LoginDialog extends Container implements Focusable {
	private tui: Pick<TUI, "requestRender">;
	private theme: Theme;
	private content = new Container();
	private input = new Input();
	private aborter = new AbortController();
	private pending?: { resolve(value: string): void; reject(error: Error): void };
	private onCancel: () => void;
	private openUrl: (url: string) => void;
	private _focused = false;

	constructor(options: {
		tui: Pick<TUI, "requestRender">;
		title: string;
		theme: Theme;
		onCancel(): void;
		/** Opens a sign-in page. Default: openInBrowser. */
		openUrl?: (url: string) => void;
	}) {
		super();
		const { theme } = options;
		this.tui = options.tui;
		this.theme = theme;
		this.onCancel = options.onCancel;
		this.openUrl = options.openUrl ?? openInBrowser;
		this.input.onSubmit = () => this.submit();
		this.input.onEscape = () => this.cancel();
		this.addChild(new Border(theme.border));
		this.addChild(new Text(theme.accent(theme.bold(options.title)), 1, 0));
		this.addChild(this.content);
		this.addChild(new Border(theme.border));
	}

	get focused(): boolean {
		return this._focused;
	}
	set focused(value: boolean) {
		this._focused = value;
		this.input.focused = value;
	}

	/** Aborted when the person cancels. */
	get signal(): AbortSignal {
		return this.aborter.signal;
	}

	private add(...components: Component[]): void {
		for (const component of components) this.content.addChild(component);
	}

	private line(text: string): Text {
		return new Text(text, 1, 0);
	}

	private hint(text: string): Text {
		return this.line(`(${text})`);
	}

	private submit(): void {
		const pending = this.pending;
		if (!pending) return;
		const value = this.input.getValue();
		this.content.children = this.content.children.map((child) => (child === this.input ? new Text(`> ${value}`, 0, 0) : child));
		this.pending = undefined;
		pending.resolve(value);
		this.tui.requestRender();
	}

	private cancel(): void {
		if (this.aborter.signal.aborted) return;
		this.aborter.abort();
		const pending = this.pending;
		this.pending = undefined;
		pending?.reject(new Error("Login cancelled"));
		this.onCancel();
	}

	private ask(): Promise<string> {
		this.input.setValue("");
		this.tui.requestRender();
		return new Promise((resolve, reject) => {
			this.pending = { resolve, reject };
		});
	}

	showAuth(url: string, instructions?: string): void {
		const { theme } = this;
		this.content.clear();
		this.add(new Spacer(1), this.line(theme.accent(link(url, url))));
		if (instructions) this.add(new Spacer(1), this.line(theme.warning(instructions)));
		const target = webUrl(url);
		if (target !== undefined) this.openUrl(target);
		this.tui.requestRender();
	}

	showDeviceCode(info: { userCode: string; verificationUri: string }): void {
		const { theme } = this;
		this.content.clear();
		this.add(new Spacer(1), this.line(theme.accent(link(info.verificationUri, info.verificationUri))), new Spacer(1));
		this.add(this.line(theme.warning(`Enter code: ${info.userCode}`)));
		this.tui.requestRender();
	}

	showWaiting(message: string): void {
		const { theme } = this;
		this.add(new Spacer(1), this.line(theme.dim(message)), this.hint(keyHint(theme, "esc", "to cancel")));
		this.tui.requestRender();
	}

	showInfo(message: string, links: readonly { url: string; label?: string }[] = [], closeHint = false): void {
		const { theme } = this;
		this.add(new Spacer(1), this.line(theme.text(message)));
		for (const { url, label } of links) this.add(this.line(theme.accent(link(label ? `${label}: ${url}` : url, url))));
		if (closeHint) this.add(new Spacer(1), this.hint(keyHint(theme, "esc", "to close")));
		this.tui.requestRender();
	}

	showProgress(message: string): void {
		this.add(this.line(this.theme.dim(message)));
		this.tui.requestRender();
	}

	showPrompt(message: string, placeholder?: string): Promise<string> {
		const { theme } = this;
		this.add(new Spacer(1), this.line(theme.text(message)));
		if (placeholder) this.add(this.line(theme.dim(`e.g., ${placeholder}`)));
		this.add(this.input, this.hint(`${keyHint(theme, "esc", "to cancel,")} ${keyHint(theme, "enter", "to submit")}`));
		return this.ask();
	}

	showManualInput(message: string): Promise<string> {
		const { theme } = this;
		this.add(new Spacer(1), this.line(theme.dim(message)), this.input, this.hint(keyHint(theme, "esc", "to cancel")));
		return this.ask();
	}

	handleInput(data: string): void {
		if (getKeybindings().matches(data, "tui.select.cancel")) {
			this.cancel();
			return;
		}
		if (this.pending) {
			this.input.handleInput(data);
			this.tui.requestRender();
		}
	}
}

const sameModel = (a: Model<Api> | undefined, b: Model<Api>) => a !== undefined && a.provider === b.provider && a.id === b.id;

export class ModelSelector extends SearchList<Model<Api>> {
	private current?: Model<Api>;
	private onSelect: (model: Model<Api>) => void;
	private onCancel: () => void;

	constructor(options: {
		models: readonly Model<Api>[];
		current?: Model<Api>;
		search?: string;
		/** A line under the title saying what the choice is for, e.g. "for checking notes". */
		note?: string;
		theme: Theme;
		onSelect(model: Model<Api>): void;
		onCancel(): void;
	}) {
		const { current, theme } = options;
		const sorted = [...options.models].sort((a, b) => Number(sameModel(current, b)) - Number(sameModel(current, a)) || a.provider.localeCompare(b.provider));
		super(theme, sorted, 10);
		this.current = current;
		this.onSelect = options.onSelect;
		this.onCancel = options.onCancel;
		this.addChild(new Border(theme.border));
		this.addChild(new Spacer(1));
		this.addChild(new Text(theme.warning("Signed-in providers only · /login for more"), 0, 0));
		if (options.note) this.addChild(new Text(theme.accent(options.note), 0, 0));
		this.addChild(new Spacer(1));
		this.prefill(options.search ?? "");
		this.addChild(this.search);
		this.addChild(new Spacer(1));
		this.addChild(this.list);
		this.addChild(new Spacer(1));
		this.addChild(new Text(`${keyHint(theme, "enter", "select")}  ${keyHint(theme, "esc", "cancel")}`, 1, 0));
		this.addChild(new Border(theme.border));
		this.filter(this.search.getValue(), 0);
		const at = this.shown.findIndex((model) => sameModel(current, model));
		if (at >= 0) {
			this.selected = at;
			this.update();
		}
	}

	protected searchText(model: Model<Api>): string {
		return `${model.id} ${model.provider} ${model.provider}/${model.id} ${model.name}`;
	}

	protected row(model: Model<Api>, selected: boolean): string {
		const { theme } = this;
		const id = selected ? theme.accent("→ ") + theme.accent(model.id) : `  ${model.id}`;
		return `${id} ${theme.muted(`[${model.provider}]`)}${sameModel(this.current, model) ? theme.accent(" ✓") : ""}`;
	}

	protected empty(): string {
		return this.all.length === 0 ? "No models: sign in with /login" : "No matching models";
	}

	protected choose(model: Model<Api>): void {
		this.onSelect(model);
	}

	protected cancel(): void {
		this.onCancel();
	}

	/** A new search starts at its best match. */
	protected override searched(query: string): void {
		this.filter(query, query ? 0 : this.selected);
	}
}

const LEVELS: Record<ModelThinkingLevel, string> = {
	off: "No reasoning",
	minimal: "Very brief reasoning (~1k tokens)",
	low: "Light reasoning (~2k tokens)",
	medium: "Moderate reasoning (~8k tokens)",
	high: "Deep reasoning (~16k tokens)",
	xhigh: "Extra-high reasoning (~32k tokens)",
	max: "Maximum reasoning",
};

export class ThinkingSelector extends Container {
	private list: SelectList;

	constructor(options: {
		levels: readonly ModelThinkingLevel[];
		current: ModelThinkingLevel;
		note?: string;
		theme: Theme;
		onSelect(level: ModelThinkingLevel): void;
		onCancel(): void;
	}) {
		super();
		const { levels, current, theme } = options;
		const items = levels.map((level) => ({ value: level, label: `${level === current ? "✓ " : "  "}${level}`, description: LEVELS[level] }));
		this.list = new SelectList(items, Math.max(1, items.length), theme.selectList, { minPrimaryColumnWidth: 12, maxPrimaryColumnWidth: 32 });
		const at = levels.indexOf(current);
		if (at >= 0) this.list.setSelectedIndex(at);
		this.list.onSelect = (item) => options.onSelect(item.value as ModelThinkingLevel);
		this.list.onCancel = () => options.onCancel();
		this.addChild(new Border(theme.border));
		this.addChild(new Spacer(1));
		this.addChild(new Text(theme.accent(theme.bold("Thinking Level")), 0, 0));
		if (options.note) this.addChild(new Text(theme.accent(options.note), 0, 0));
		this.addChild(new Spacer(1));
		this.addChild(this.list);
		this.addChild(new Spacer(1));
		this.addChild(new Text(`${keyHint(theme, "enter", "select")}  ${keyHint(theme, "esc", "cancel")}`, 1, 0));
		this.addChild(new Border(theme.border));
	}

	handleInput(data: string): void {
		this.list.handleInput(data);
	}
}
