// PDF sources. Extracted text is what the hidden guide searches; the person is shown the real page region.
import * as mupdf from "mupdf";

// mupdf writes what it finds wrong in a damaged PDF straight to the terminal, through omo's screen. omo reads such a
// PDF as far as it can, and a PDF it cannot read at all is reported as skipped, so the messages are dropped.
mupdf.setLog(() => {});

interface PageLine {
	text: string;
	/** Left, top, right and bottom of the line on the page, in PDF points. Blank separator lines have none. */
	box?: [number, number, number, number];
}

interface StructuredText {
	blocks: Array<{ type: string; lines?: Array<{ text: string; bbox: { x: number; y: number; w: number; h: number }; font?: { size?: number } }> }>;
}

function open(bytes: Uint8Array): mupdf.Document {
	return mupdf.Document.openDocument(bytes, "application/pdf");
}

/** One entry per text line, with a blank line between blocks. The same page always gives the same lines. */
function pageLines(page: mupdf.Page): PageLine[] {
	const structured = JSON.parse(page.toStructuredText("preserve-whitespace").asJSON()) as StructuredText;
	const lines: PageLine[] = [];
	for (const block of structured.blocks) {
		if (block.type !== "text" || !block.lines?.length) continue;
		if (lines.length) lines.push({ text: "" });
		for (const line of block.lines) {
			const { x, y, w, h } = line.bbox;
			lines.push({ text: line.text.trimEnd(), box: [x, y, x + w, y + h] });
		}
	}
	return lines;
}

/**
 * Each page's title, as its own words: the line set in the largest type, with the lines of the same size that follow
 * it in its block. None when nothing on the page stands out from the text, and never a line that heads or foots most
 * pages, such as the course's name.
 */
export function pageTitles(bytes: Uint8Array): (string | undefined)[] {
	const doc = open(bytes);
	const pages: { text: string; size: number; block: number }[][] = [];
	for (let i = 0; i < doc.countPages(); i++) {
		const structured = JSON.parse(doc.loadPage(i).toStructuredText("preserve-whitespace").asJSON()) as StructuredText;
		pages.push(
			structured.blocks.flatMap((b, block) =>
				b.type === "text" ? (b.lines ?? []).map((l) => ({ text: l.text.replace(/\s+/g, " ").trim(), size: l.font?.size ?? 0, block })) : [],
			),
		);
	}
	const onPages = new Map<string, number>();
	for (const lines of pages) for (const text of new Set(lines.map((l) => l.text))) onPages.set(text, (onPages.get(text) ?? 0) + 1);
	const running = (text: string) => (onPages.get(text) ?? 0) >= Math.max(3, pages.length * 0.3);
	const sizes = pages.flatMap((lines) => lines.filter((l) => /\p{L}{2}/u.test(l.text)).map((l) => l.size)).sort((a, b) => a - b);
	const body = sizes[Math.floor(sizes.length / 2)] ?? 0;
	return pages.map((lines) => {
		const words = lines.filter((l) => /\p{L}{2}/u.test(l.text) && !running(l.text));
		const largest = Math.max(0, ...words.map((l) => l.size));
		if (largest < body * 1.15) return undefined;
		const first = lines.indexOf(words.find((l) => l.size === largest)!);
		const title = [lines[first].text];
		for (let i = first + 1; i < lines.length && lines[i].block === lines[first].block && Math.abs(lines[i].size - largest) < 0.5; i++) title.push(lines[i].text);
		return title.join(" ");
	});
}

/** The text of every page, in order. */
export function extractPdf(bytes: Uint8Array): string[] {
	const doc = open(bytes);
	const pages: string[] = [];
	for (let i = 0; i < doc.countPages(); i++) {
		pages.push(
			pageLines(doc.loadPage(i))
				.map((l) => l.text)
				.join("\n"),
		);
	}
	return pages;
}

/**
 * A PNG of the region of a page that holds the given lines of its extracted text: their own box with a small margin,
 * stopping short of the lines just above and below, so nothing of a neighbouring line shows.
 */
export function renderLines(bytes: Uint8Array, page: number, startLine: number, endLine: number): Uint8Array {
	const pdfPage = open(bytes).loadPage(page - 1);
	const [pageLeft, pageTop, pageRight, pageBottom] = pdfPage.getBounds();
	const lines = pageLines(pdfPage);
	const boxes = lines.slice(startLine - 1, endLine).flatMap((l) => (l.box ? [l.box] : []));
	const margin = 6;
	let [x0, top, x1, bottom] = [pageLeft, pageTop, pageRight, pageBottom];
	if (boxes.length) {
		const [left, high, right, low] = [Math.min(...boxes.map((b) => b[0])), Math.min(...boxes.map((b) => b[1])), Math.max(...boxes.map((b) => b[2])), Math.max(...boxes.map((b) => b[3]))];
		// Only a neighbour wholly above or below limits the band; one beside it, in another column, does not.
		const above = lines.slice(0, startLine - 1).findLast((l) => l.box)?.box;
		const below = lines.slice(endLine).find((l) => l.box)?.box;
		x0 = Math.max(pageLeft, left - margin);
		x1 = Math.min(pageRight, right + margin);
		top = Math.max(pageTop, high - margin, above && above[3] <= high ? above[3] : -Infinity);
		bottom = Math.min(pageBottom, low + margin, below && below[1] >= low ? below[1] : Infinity);
	}

	const scale = 2;
	const pixmap = new mupdf.Pixmap(
		mupdf.ColorSpace.DeviceRGB,
		[Math.floor(x0 * scale), Math.floor(top * scale), Math.ceil(x1 * scale), Math.ceil(bottom * scale)],
		false,
	);
	pixmap.clear(255);
	const device = new mupdf.DrawDevice(mupdf.Matrix.scale(scale, scale), pixmap);
	pdfPage.run(device, mupdf.Matrix.identity);
	device.close();
	return pixmap.asPNG();
}
