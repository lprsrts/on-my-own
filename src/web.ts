// Web sources. A page is fetched once and kept, so what was read stays checkable if the page changes.
import { Defuddle } from "defuddle/node";
import { parseHTML } from "linkedom";
import { USER_AGENT } from "./identity.ts";

export interface Fetched {
	kind: "pdf" | "html";
	bytes: Uint8Array;
}

export interface FetchOptions {
	timeoutMs?: number;
	maxBytes?: number;
}

export async function fetchSource(url: string, options: FetchOptions = {}): Promise<Fetched> {
	const timeoutMs = options.timeoutMs ?? 20_000;
	const maxBytes = options.maxBytes ?? 40_000_000;
	const parsed = URL.parse(url);
	if (!parsed) throw new Error(`${url}: not a valid URL`);
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error(`${url}: only http and https can be fetched`);
	try {
		const response = await fetch(url, { headers: { "user-agent": USER_AGENT }, signal: AbortSignal.timeout(timeoutMs) });
		if (!response.ok) throw new Error(`${url}: ${response.status} ${response.statusText}`);
		if (response.headers.has("content-length") && Number(response.headers.get("content-length")) > maxBytes) {
			await response.body?.cancel();
			throw new Error(`${url}: larger than ${maxBytes} bytes`);
		}
		// Stops as soon as the body grows past the limit; throwing out of the loop cancels the stream.
		const chunks: Uint8Array[] = [];
		let total = 0;
		for await (const chunk of response.body ?? []) {
			total += chunk.byteLength;
			if (total > maxBytes) throw new Error(`${url}: larger than ${maxBytes} bytes`);
			chunks.push(chunk);
		}
		const bytes = Buffer.concat(chunks);
		const type = response.headers.get("content-type") ?? "";
		const isPdf = type.includes("application/pdf") || bytes.subarray(0, 5).toString("latin1") === "%PDF-";
		return { kind: isPdf ? "pdf" : "html", bytes };
	} catch (error) {
		if (error instanceof Error && error.name === "TimeoutError") throw new Error(`${url}: timed out`, { cause: error });
		throw error;
	}
}

/**
 * The main content of a page as Markdown, without navigation, ads and footers. A formula keeps the LaTeX the page
 * itself was written with, and a formula set on its own lines becomes one line, $$ ... $$, with an empty line on
 * each side: a pointer to lines can then never hold half a formula.
 */
export async function pageToMarkdown(html: string, url: string): Promise<string> {
	const { document } = parseHTML(html);
	// Wikipedia's pages carry each formula's LaTeX beside the drawn formula. Handing it to the extraction as the
	// formula's LaTeX keeps the author's own, in place of LaTeX worked back out of the drawing.
	for (const math of document.querySelectorAll("math[data-mw]")) {
		if (math.hasAttribute("data-latex")) continue;
		try {
			const tex = JSON.parse(math.getAttribute("data-mw") ?? "")?.body?.extsrc;
			if (typeof tex === "string" && tex.trim()) math.setAttribute("data-latex", tex.trim());
		} catch {
			// Not the data this looks for; the extraction falls back to the drawn formula.
		}
	}
	// A link becomes its words, so the copy reads as the page's text. Only a footnote mark stays, because the
	// extraction finds footnotes by it: a link to a place in the page, set as a superscript or pointing at a list
	// item, and not into a heading.
	for (const link of document.querySelectorAll("a")) {
		const href = link.getAttribute("href") ?? "";
		const target = href.length > 1 && href.startsWith("#") ? document.getElementById(href.slice(1)) : null;
		const footnote =
			target !== null &&
			!target.closest("h1, h2, h3, h4, h5, h6") &&
			(link.closest("sup") !== null || link.querySelector("sup") !== null || target.closest("li") !== null);
		if (!footnote) link.replaceWith(...link.childNodes);
	}
	const result = await Defuddle(document as unknown as Document, url, { markdown: true, useAsync: false, removeImages: true });
	// Drop footnote marks and the footnotes themselves. The extraction puts a space between emphasis and a hyphen
	// or slash that follows it directly on the page ("*x* -component"); that space is taken out again.
	return result.content
		.replace(/^\[\^[^\]]+\]:.*$/gm, "")
		.replace(/\[\^[^\]]+\]/g, "")
		.replace(/\* (?=[-/]\p{L})/gu, "*")
		.replace(/[ \t]*(?:^|\n)\$\$\n([^]*?)\n\$\$[ \t]*(?:\n[ \t]*|$)/g, (_, tex: string) => `\n\n$$ ${tex.trim().split(/\s*\n\s*/).join(" ")} $$\n\n`)
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

/** A link that opens the page scrolled to the passage, in browsers that support text fragments. */
export function textFragmentLink(url: string, passage: string): string {
	const plain = passage
		.split("\n")
		.find((line) => line.trim() !== "")
		?.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/[#*_`>|]/g, "")
		.trim();
	const words = plain?.split(/\s+/).slice(0, 8).join(" ");
	if (!words) return url;
	return `${url.split("#")[0]}#:~:text=${encodeURIComponent(words).replace(/-/g, "%2D")}`;
}
