// Formulas written as LaTeX in a source. A formula set on its own lines between $$ is drawn as an image (MathJax
// makes the drawing, resvg turns it into a PNG); a short formula inside a sentence is written with Unicode
// characters (pi-tui's renderLatex) where that can be done on one line. Whatever cannot be shown cleanly stays as it
// is in the source.
import { renderLatex } from "@earendil-works/pi-tui";
import { Resvg } from "@resvg/resvg-js";

export type Piece = { kind: "text"; text: string } | { kind: "formula"; tex: string; source: string };

/**
 * Cuts a passage into text and the formulas set on their own lines: a line holding only $$, the formula with no
 * empty line in it, and a closing $$ line, or all of that on one line. A passage can begin or end in the middle of
 * a formula; a $$ without its partner is left as text.
 */
export function splitFormulas(text: string): Piece[] {
	const pieces: Piece[] = [];
	const lines = text.split("\n");
	let plain: string[] = [];
	const flush = () => {
		if (plain.length) pieces.push({ kind: "text", text: plain.join("\n") });
		plain = [];
	};
	for (let i = 0; i < lines.length; i++) {
		const oneLine = /^\s*\$\$(.+)\$\$\s*$/.exec(lines[i]);
		if (oneLine) {
			flush();
			pieces.push({ kind: "formula", tex: oneLine[1].trim(), source: lines[i] });
			continue;
		}
		if (lines[i].trim() === "$$") {
			let end = i + 1;
			while (end < lines.length && lines[end].trim() !== "" && lines[end].trim() !== "$$") end++;
			if (end > i + 1 && end < lines.length && lines[end].trim() === "$$") {
				flush();
				pieces.push({ kind: "formula", tex: lines.slice(i + 1, end).join("\n").trim(), source: lines.slice(i, end + 1).join("\n") });
				i = end;
				continue;
			}
		}
		plain.push(lines[i]);
	}
	flush();
	return pieces;
}

/** Formulas inside a sentence ($...$), in Unicode where they can be written on one line; otherwise unchanged. */
export function inlineFormulas(text: string): string {
	// As in pandoc: no space just inside the dollar signs and no digit after the closing one, so prices are left alone.
	return text.replace(/(?<![\\$])\$(?!\s)([^$\n]+)(?<!\s)\$(?![$\d])/g, (source, tex: string) => {
		const shown = renderLatex(tex);
		return shown && faithful(tex, shown) ? shown : source;
	});
}

const count = (text: string, char: string) => text.split(char).length - 1;

/**
 * Whether renderLatex wrote the formula on one line without making anything up. Where it cannot draw a command it
 * falls back to words and ASCII markup of its own ("overline(AB)", "(n choose k)", "lim[x→0]"), and it shows the
 * argument of some commands bare ("\underbrace{a}" as "a"). Each command is judged by how renderLatex itself
 * renders it, so no list of commands is kept here.
 */
function faithful(tex: string, shown: string): boolean {
	if (shown.includes("\n")) return false;
	const commands = new Set(Array.from(tex.matchAll(/\\([A-Za-z]+)/g), (m) => m[1]));
	// A word on screen is made of the formula's own letters in order ("\mathrm{d}x" as "dx"), or is what a command
	// alone renders as ("\sin" as "sin").
	const letters = tex.replace(/\\[A-Za-z]+/g, "").replace(/[^A-Za-z]/g, "");
	const named = new Set<string>();
	for (const c of commands) {
		const alone = renderLatex(`\\${c}`)?.trim();
		if (alone) named.add(alone);
		// A command that needs an argument and shows it unchanged drops what it means. Only a change of letter
		// style, LaTeX's \text... and \math... commands, may be dropped that way.
		if (alone === undefined && renderLatex(`\\${c}{x}`) === "x" && !/^(text|math|mbox$)/.test(c)) return false;
	}
	if ((shown.match(/[A-Za-z]+/g) ?? []).some((w) => !letters.includes(w) && !named.has(w))) return false;
	return ["[", "]", "_", "^"].every((char) => count(shown, char) <= count(tex, char));
}

/**
 * Lowered and raised text that a web page marks with <sub> and <sup>, in Unicode where the characters exist
 * (10<sup>-7</sup> becomes 10⁻⁷), otherwise with _ or ^ before it.
 */
export function subSup(text: string): string {
	return text.replace(/<(sub|sup)>([^<\n]*)<\/\1>/g, (_, tag: string, inner: string) => {
		const mark = tag === "sub" ? "_" : "^";
		const shown = renderLatex(`${mark}{${inner.replaceAll("−", "-")}}`);
		return !shown || /[_^]/.test(shown) ? `${mark}${inner}` : shown;
	});
}

export interface FormulaImage {
	png: Uint8Array;
	/** Size in ex, the height of a lower-case x: about half a line of text. */
	widthEx: number;
	heightEx: number;
}

interface MathJaxApi {
	init(config: object): Promise<unknown>;
	tex2svgPromise(tex: string, options: { display: boolean }): Promise<unknown>;
	startup: { adaptor: { innerHTML(node: unknown): string } };
}
let mathjax: Promise<MathJaxApi> | undefined;
function loadMathJax(): Promise<MathJaxApi> {
	mathjax ??= (async () => {
		const mj = (await import("mathjax")).default as MathJaxApi;
		// \hdots is not LaTeX but appears in Wikipedia's formulas.
		await mj.init({
			loader: { load: ["input/tex", "output/svg"] },
			svg: { fontCache: "none" },
			tex: {
				macros: { hdots: "\\dots" },
				// A command MathJax does not know is an error, not red text in the drawing.
				packages: { "[-]": ["noundefined"] },
				formatError: (_jax: unknown, error: Error) => {
					throw error;
				},
			},
		});
		return mj;
	})();
	return mathjax;
}

/** Pixels per ex in the PNG: enough for a sharp formula on a high-density screen. */
const EX_PX = 20;

/** The formula drawn in the given colour on a clear background, or undefined when MathJax cannot read it. */
export async function formulaImage(tex: string, color: string): Promise<FormulaImage | undefined> {
	const mj = await loadMathJax();
	let html: string;
	try {
		html = mj.startup.adaptor.innerHTML(await mj.tex2svgPromise(tex, { display: true }));
	} catch {
		return undefined;
	}
	const size = /width="([\d.]+)ex" height="([\d.]+)ex"/.exec(html);
	if (!size) return undefined;
	const widthEx = Number(size[1]);
	const heightEx = Number(size[2]);
	const svg = html
		.replace(size[0], `width="${widthEx * EX_PX}" height="${heightEx * EX_PX}"`)
		.replaceAll("currentColor", color);
	return { png: new Resvg(svg).render().asPng(), widthEx, heightEx };
}
