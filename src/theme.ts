// omo's colours: one palette for dark terminals and one for light ones.
import {
	type Color,
	type DefaultTextStyle,
	type EditorTheme,
	getTerminalColorMode,
	type MarkdownTheme,
	okhslColor,
	type SelectListTheme,
	styleText,
	type TextStyle,
} from "@earendil-works/pi-tui";

export type Paint = (text: string) => string;

export const THEMES = ["system", "dark", "light"] as const;
export type Mode = "dark" | "light";

export interface Theme {
	mode: Mode;
	accent: Paint;
	text: Paint;
	muted: Paint;
	dim: Paint;
	success: Paint;
	warning: Paint;
	error: Paint;
	border: Paint;
	bold: Paint;
	/** For the person's own words (UserMessage). */
	userMessage: DefaultTextStyle;
	selectList: SelectListTheme;
	/** Code is shown plain: no highlightCode. */
	markdown: MarkdownTheme;
	editor: EditorTheme;
}

interface Palette {
	text: Color;
	muted: Color;
	dim: Color;
	accent: Color;
	blue: Color;
	green: Color;
	red: Color;
	yellow: Color;
	border: Color;
	userBg: Color;
}

const PALETTES: Record<Mode, Palette> = {
	dark: {
		text: okhslColor(234, 0.03, 0.89),
		muted: okhslColor(229, 0.06, 0.67),
		dim: okhslColor(229, 0.08, 0.56),
		accent: okhslColor(295, 0.5, 0.67),
		blue: okhslColor(232, 0.54, 0.67),
		green: okhslColor(159, 0.59, 0.67),
		red: okhslColor(20, 0.72, 0.67),
		yellow: okhslColor(83, 0.88, 0.67),
		border: okhslColor(231, 0.57, 0.65),
		userBg: okhslColor(233, 0.41, 0.24),
	},
	light: {
		text: okhslColor(225, 0.05, 0.27),
		muted: okhslColor(229, 0.08, 0.47),
		dim: okhslColor(229, 0.07, 0.59),
		accent: okhslColor(295, 0.6, 0.46),
		blue: okhslColor(231, 0.68, 0.47),
		green: okhslColor(159, 0.75, 0.46),
		red: okhslColor(20, 0.91, 0.47),
		yellow: okhslColor(83, 0.99, 0.47),
		border: okhslColor(231, 0.67, 0.55),
		userBg: okhslColor(235, 0.19, 0.91),
	},
};

/** "dark" or "light" for a theme setting: "dark"/"light" as named; "system", undefined or anything else -> light when
 * COLORFGBG's last field is 7 or 15, else dark. */
export function themeMode(setting: string | undefined, env: NodeJS.ProcessEnv = process.env): Mode {
	if (setting === "dark" || setting === "light") return setting;
	const background = env.COLORFGBG?.split(";").at(-1)?.trim();
	return background === "7" || background === "15" ? "light" : "dark";
}

const paint = (style: TextStyle): Paint => (text) => styleText(text, style, getTerminalColorMode());

export function createTheme(mode: Mode): Theme {
	const p = PALETTES[mode];
	const accent = paint({ fg: p.accent });
	const text = paint({ fg: p.text });
	const muted = paint({ fg: p.muted });
	const dim = paint({ fg: p.dim });
	const selectList: SelectListTheme = {
		selectedPrefix: accent,
		selectedText: accent,
		description: muted,
		scrollInfo: muted,
		noMatch: muted,
	};
	return {
		mode,
		accent,
		text,
		muted,
		dim,
		success: paint({ fg: p.green }),
		warning: paint({ fg: p.yellow }),
		error: paint({ fg: p.red }),
		border: paint({ fg: p.border }),
		bold: paint({ bold: true }),
		userMessage: { color: text, bgColor: paint({ bg: p.userBg }) },
		selectList,
		markdown: {
			heading: paint({ fg: p.yellow, bold: true }),
			link: paint({ fg: p.blue }),
			linkUrl: muted,
			code: accent,
			codeBlock: paint({ fg: p.green }),
			codeBlockBorder: muted,
			quote: paint({ fg: p.muted, italic: true }),
			quoteBorder: muted,
			hr: muted,
			listBullet: accent,
			bold: paint({ bold: true }),
			italic: paint({ italic: true }),
			strikethrough: paint({ strikethrough: true }),
			underline: paint({ underline: true }),
		},
		editor: { borderColor: dim, selectList },
	};
}

/** A key and what it does, as the status line and dialogs show it: dim key, muted " description". */
export function keyHint(theme: Theme, key: string, description: string): string {
	return theme.dim(key) + theme.muted(` ${description}`);
}
