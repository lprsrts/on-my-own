// Files the person hands a model whole: a photo of a page, a screenshot, a PDF, a voice recording. pi-ai sends only
// text and images, so a file travels as pi-ai's image block carrying its own MIME type, and mediaPayload turns that
// block into the part each provider's API takes for audio or a document. Gemini's API takes any MIME type in the
// part pi-ai already writes, so it needs no change.
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { basename, extname } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import type { ImageContent } from "@earendil-works/pi-ai";
import { PhotonImage, resize, SamplingFilter } from "@silvia-odwyer/photon-node";
import exifr from "exifr";
import type { ChatModel } from "./models.ts";

// exif-be-gone is CommonJS and exports the class itself, which its types call the default export.
const ExifTransformer: typeof import("exif-be-gone").default = createRequire(import.meta.url)("exif-be-gone");

/** By file name ending; nothing else is read whole. */
export const MEDIA_TYPES: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".gif": "image/gif",
	".heic": "image/heic",
	".heif": "image/heif",
	".pdf": "application/pdf",
	".mp3": "audio/mpeg",
	".wav": "audio/wav",
	".m4a": "audio/mp4",
	".aac": "audio/aac",
	".ogg": "audio/ogg",
	".oga": "audio/ogg",
	".opus": "audio/ogg",
	".flac": "audio/flac",
	".webm": "audio/webm",
	".aiff": "audio/aiff",
	".aif": "audio/aiff",
};

/**
 * Most bytes of one file. Gemini takes at most 20 MB per request inline, and base64 makes the file a third larger,
 * so 14 MB leaves room for the rest of the request.
 */
export const MAX_MEDIA_BYTES = 14 * 1024 * 1024;

export interface Media {
	/** pi-ai's image block, carrying the file's own MIME type; a photo without its metadata, and shrunk if big. */
	block: ImageContent;
	name: string;
	path: string;
	/** The file as it is. */
	original: Buffer;
}

export type MediaKind = "image" | "audio" | "document";
export const kindOf = (mimeType: string): MediaKind =>
	mimeType.startsWith("image/") ? "image" : mimeType.startsWith("audio/") ? "audio" : "document";

export const mediaType = (path: string): string | undefined => MEDIA_TYPES[extname(path).toLowerCase()];

/** Reads a file whole, or says why it cannot be sent. */
export async function readMedia(path: string): Promise<Media> {
	const mimeType = mediaType(path);
	if (!mimeType) throw new Error(`${basename(path)}: not an image, PDF or audio file`);
	const original = await readFile(path);
	const sent = SHRINKABLE.has(mimeType) ? await forSending(original, mimeType) : { data: original, mimeType };
	const size = sent.data.length;
	if (size > MAX_MEDIA_BYTES) throw new Error(`${basename(path)} is ${Math.ceil(size / 2 ** 20)} MB; at most ${MAX_MEDIA_BYTES / 2 ** 20} MB can be sent`);
	return { block: { type: "image", data: sent.data.toString("base64"), mimeType: sent.mimeType }, name: basename(path), path, original };
}

/** Longest side a photo is sent at. Handwriting stays legible, and providers scale larger images down anyway. */
export const MAX_IMAGE_SIDE = 2048;
/** Most bytes of a photo sent: Anthropic takes at most 5 MB of base64 per image, which is 3.75 MB of file. */
export const MAX_IMAGE_BYTES = 3.5 * 2 ** 20;
const SHRINKABLE = new Set(["image/png", "image/jpeg", "image/webp"]);

/**
 * A photo as it is sent: without its metadata (where and when it was taken, the camera), which exif-be-gone removes
 * without decoding the image. A photo larger than MAX_IMAGE_SIDE or MAX_IMAGE_BYTES, or one that is shown turned, is
 * sent as a new JPEG instead, smaller and upright, which carries no metadata. Photon (as in pi's app) decodes and
 * resizes.
 */
export async function forSending(bytes: Buffer, mimeType: string): Promise<{ data: Buffer; mimeType: string }> {
	const orientation = mimeType === "image/png" ? 1 : ((await exifr.orientation(bytes).catch(() => undefined)) ?? 1);
	const image = PhotonImage.new_from_byteslice(bytes);
	try {
		const [w, h] = [image.get_width(), image.get_height()];
		const scale = Math.min(1, MAX_IMAGE_SIDE / Math.max(w, h));
		if (scale === 1 && bytes.length <= MAX_IMAGE_BYTES && orientation === 1) {
			return { data: Buffer.concat(await Readable.from([bytes]).pipe(new ExifTransformer()).toArray()), mimeType };
		}
		const resized = resize(image, Math.max(1, Math.round(w * scale)), Math.max(1, Math.round(h * scale)), SamplingFilter.Lanczos3);
		const shown = upright(resized, orientation);
		try {
			for (const quality of [90, 80, 70, 60]) {
				const jpeg = Buffer.from(shown.get_bytes_jpeg(quality));
				if (jpeg.length <= MAX_IMAGE_BYTES) return { data: jpeg, mimeType: "image/jpeg" };
			}
			throw new Error(`a photo stays over ${MAX_IMAGE_BYTES / 2 ** 20} MB even shrunk`);
		} finally {
			if (shown !== resized) shown.free();
			resized.free();
		}
	} finally {
		image.free();
	}
}

/** The image as EXIF orientation 1 to 8 says it is shown: mirrored, turned, or both. */
function upright(image: PhotonImage, orientation: number): PhotonImage {
	if (!(orientation >= 2 && orientation <= 8)) return image;
	const [w, h] = [image.get_width(), image.get_height()];
	const [W, H] = orientation >= 5 ? [h, w] : [w, h];
	const src = image.get_raw_pixels();
	const dst = new Uint8Array(src.length);
	// For each pixel shown, the pixel stored.
	const from: Record<number, (x: number, y: number) => [number, number]> = {
		2: (x, y) => [w - 1 - x, y],
		3: (x, y) => [w - 1 - x, h - 1 - y],
		4: (x, y) => [x, h - 1 - y],
		5: (x, y) => [y, x],
		6: (x, y) => [y, h - 1 - x],
		7: (x, y) => [w - 1 - y, h - 1 - x],
		8: (x, y) => [w - 1 - y, x],
	};
	const at = from[orientation];
	for (let y = 0; y < H; y++) {
		for (let x = 0; x < W; x++) {
			const [sx, sy] = at(x, y);
			const s = (sy * w + sx) * 4;
			dst.set(src.subarray(s, s + 4), (y * W + x) * 4);
		}
	}
	return new PhotonImage(dst, W, H);
}

const GOOGLE = new Set(["google-generative-ai", "google-vertex"]);
const RESPONSES = new Set(["openai-responses", "openai-codex-responses", "azure-openai-responses"]);

/** Why the model cannot take this kind of file through omo, or undefined when it can. */
export function refusal(model: ChatModel, mimeType: string): string | undefined {
	const api = model.api;
	const name = `${model.provider}/${model.id}`;
	if (!model.input.includes("image")) return `${name} reads text only`;
	const kind = kindOf(mimeType);
	if (GOOGLE.has(api)) return undefined;
	if (mimeType === "image/heic" || mimeType === "image/heif") return `${name} cannot read HEIC photos; a Gemini model can`;
	if (kind === "image") return undefined;
	if (kind === "document" && (api === "anthropic-messages" || api === "openai-completions" || RESPONSES.has(api))) return undefined;
	if (kind === "audio" && api === "openai-completions") return undefined;
	return `${name} cannot take ${kind === "audio" ? "audio" : "PDFs"} through omo; a Gemini model can`;
}

/** The format name OpenAI-style chat APIs give audio: "mp3", "wav", "m4a", ... */
const audioFormat = (mimeType: string) => ({ "audio/mpeg": "mp3", "audio/mp4": "m4a" })[mimeType] ?? mimeType.slice("audio/".length);
const DATA_URL = /^data:([^;,]+);base64,(.*)$/s;
const fileName = (mimeType: string) => (mimeType === "application/pdf" ? "note.pdf" : "note");

type Part = Record<string, unknown>;
const isPart = (value: unknown): value is Part => typeof value === "object" && value !== null && !Array.isArray(value);

/** The part one API takes for a file pi-ai wrote as an image part, or the part unchanged. */
function rewritePart(api: string, part: Part): Part {
	if (api === "openai-completions" && part.type === "image_url" && isPart(part.image_url)) {
		const [, mimeType, data] = DATA_URL.exec(String(part.image_url.url)) ?? [];
		if (!mimeType || mimeType.startsWith("image/")) return part;
		if (mimeType.startsWith("audio/")) return { type: "input_audio", input_audio: { data, format: audioFormat(mimeType) } };
		return { type: "file", file: { filename: fileName(mimeType), file_data: part.image_url.url } };
	}
	if (RESPONSES.has(api) && part.type === "input_image") {
		const [, mimeType] = DATA_URL.exec(String(part.image_url)) ?? [];
		if (!mimeType || mimeType.startsWith("image/")) return part;
		return { type: "input_file", filename: fileName(mimeType), file_data: part.image_url };
	}
	if (api === "anthropic-messages" && part.type === "image" && isPart(part.source)) {
		const mimeType = String(part.source.media_type);
		if (mimeType.startsWith("image/")) return part;
		return { ...part, type: "document" };
	}
	return part;
}

/** Walks a request body and rewrites every part that carries a file as an image. */
function rewrite(api: string, node: unknown): unknown {
	if (Array.isArray(node)) return node.map((item) => rewrite(api, item));
	if (!isPart(node)) return node;
	const part = rewritePart(api, node);
	if (part !== node) return part;
	return Object.fromEntries(Object.entries(node).map(([key, value]) => [key, rewrite(api, value)]));
}

/** For pi-ai's onPayload: the request with audio and documents in the parts the model's API takes. */
export function mediaPayload(payload: unknown, model: { api: string }): unknown {
	return GOOGLE.has(model.api) ? undefined : rewrite(model.api, payload);
}

/** A file named in text, as a terminal pastes a dropped file, and where its name stands in the text. */
export interface FileSpan {
	start: number;
	end: number;
	path: string;
}

/**
 * The text split into words as a shell splits them, with where each stands: a backslash escapes the next character,
 * and quotes at the start of a word group up to the matching quote. A quote inside a word, as in "R's", is a letter.
 */
function words(text: string): { start: number; end: number; value: string }[] {
	const found: { start: number; end: number; value: string }[] = [];
	let i = 0;
	while (i < text.length) {
		while (i < text.length && /\s/.test(text[i])) i++;
		if (i === text.length) break;
		const start = i;
		let value = "";
		let quote: string | undefined;
		for (; i < text.length && (quote || !/\s/.test(text[i])); i++) {
			const c = text[i];
			if (quote) {
				if (c === quote) quote = undefined;
				else value += c;
			} else if ((c === "'" || c === '"') && i === start) quote = c;
			else if (c === "\\" && i + 1 < text.length) value += text[++i];
			else value += c;
		}
		found.push({ start, end: i, value });
	}
	return found;
}

const asPath = (word: string) => {
	if (word.startsWith("file://")) {
		try {
			return fileURLToPath(word);
		} catch {
			return undefined;
		}
	}
	return word === "~" || word.startsWith("~/") ? homedir() + word.slice(1) : word;
};

/**
 * The files named in text pasted or typed at the prompt: an absolute path, shell-escaped or quoted, or a file://
 * address, that exists and is taken. Everything else in the text is left as it is.
 */
export function fileSpans(text: string, exists: (path: string) => boolean, take: (path: string) => boolean = (path) => mediaType(path) !== undefined): FileSpan[] {
	const file = (value: string) => {
		const path = asPath(value);
		return path?.startsWith("/") && take(path) && exists(path) ? path : undefined;
	};
	return words(text).flatMap(({ start, end, value }) => {
		const path = file(value);
		if (path) return [{ start, end, path }];
		// Punctuation typed right after a file's name, as in "see /tmp/page.pdf, then": the name without it.
		const after = /[,.;:!?)]+$/.exec(text.slice(start, end))?.[0];
		const bare = after && value.endsWith(after) ? file(value.slice(0, -after.length)) : undefined;
		return bare ? [{ start, end: end - after!.length, path: bare }] : [];
	});
}

/** The files, when the text is nothing but files. */
export function droppedFiles(text: string, exists: (path: string) => boolean, take?: (path: string) => boolean): string[] | undefined {
	const spans = fileSpans(text, exists, take);
	const rest = spans.reduceRight((left, span) => left.slice(0, span.start) + left.slice(span.end), text);
	return spans.length && rest.trim() === "" ? spans.map((span) => span.path) : undefined;
}

/** A path as a terminal pastes a dropped file, so fileSpans finds it again: spaces, quotes and backslashes escaped. */
export const escapePath = (path: string) => path.replace(/([\s'"\\])/g, "\\$1");

/** The text with each file's name replaced by what was read from it; when there is nothing else, one per paragraph. */
export function replaceFiles(text: string, spans: FileSpan[], texts: string[]): string {
	const rest = spans.reduceRight((left, span) => left.slice(0, span.start) + left.slice(span.end), text);
	if (rest.trim() === "") return texts.join("\n\n");
	return spans.reduceRight((out, span, i) => out.slice(0, span.start) + texts[i] + out.slice(span.end), text);
}
