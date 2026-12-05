// Settings and the store in a new temporary folder, however the test is run: never the person's own.
import "./isolate.ts";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { crc32 } from "node:zlib";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { PhotonImage } from "@silvia-odwyer/photon-node";
import exifr from "exifr";
import { droppedFiles, escapePath, fileSpans, kindOf, MAX_IMAGE_SIDE, mediaPayload, refusal, forSending, replaceFiles } from "../src/media.ts";
import { type ChatModel, createRuntime } from "../src/models.ts";
import { env, temp } from "./faux.ts";

const there = (...paths: string[]) => (path: string) => paths.includes(path);

test("a dropped file is read as a terminal pastes it: escaped, quoted, as a file address, or several", () => {
	const shot = "/Users/a/Desktop/Screenshot 2026-12-03 at 10.15.32 AM.png";
	const memo = "/Users/a/Voice Memos/New Recording (2).m4a";
	const exists = there(shot, memo, "/tmp/page.pdf");
	assert.deepEqual(droppedFiles("/Users/a/Desktop/Screenshot\\ 2026-12-03\\ at\\ 10.15.32\\ AM.png", exists), [shot]);
	assert.deepEqual(droppedFiles(`'${memo}'`, exists), [memo]);
	assert.deepEqual(droppedFiles("/Users/a/Voice\\ Memos/New\\ Recording\\ \\(2\\).m4a /tmp/page.pdf ", exists), [memo, "/tmp/page.pdf"]);
	assert.deepEqual(droppedFiles("file:///tmp/page.pdf", exists), ["/tmp/page.pdf"]);
	// Anything that is not every word a file omo can send stays text.
	assert.equal(droppedFiles("/tmp/page.pdf is where I got stuck", exists), undefined);
	assert.equal(droppedFiles("/tmp/missing.pdf", exists), undefined);
	assert.equal(droppedFiles("/tmp/notes.txt", there("/tmp/notes.txt")), undefined);
	assert.equal(droppedFiles("page.pdf", there("page.pdf")), undefined);
	assert.equal(droppedFiles("V = IR, so the current halves", exists), undefined);
	assert.equal(droppedFiles("", exists), undefined);
});

test("files named among typed words are found where they are, and replaced there by what was read in them", () => {
	const memo = "/Users/a/Voice Memos/New Recording.m4a";
	const exists = there(memo, "/tmp/page.pdf", "/tmp/notes.txt");
	const text = `so R's role: ${escapePath(memo)} and '/tmp/page.pdf', not /tmp/notes.txt or /tmp/missing.png`;
	const spans = fileSpans(text, exists);
	// An apostrophe inside a word opens no quote; a text file is not one to transcribe; a missing one stays text.
	assert.deepEqual(spans.map((s) => s.path), [memo, "/tmp/page.pdf"]);
	assert.equal(text.slice(spans[0].start, spans[0].end), escapePath(memo));
	assert.equal(replaceFiles(text, spans, ["the loop law", "V = IR"]), "so R's role: the loop law and V = IR, not /tmp/notes.txt or /tmp/missing.png");
	// Nothing but files: their texts one after another.
	const only = `${escapePath(memo)} /tmp/page.pdf`;
	assert.equal(replaceFiles(only, fileSpans(only, exists), ["one", "two"]), "one\n\ntwo");
	// An escaped path reads back as the path, whatever it holds.
	const odd = `/tmp/it's "a" back\\slash.png`;
	assert.deepEqual(droppedFiles(escapePath(odd), there(odd)), [odd]);
});

/** A JPEG with an EXIF block saying how it is shown. */
function withOrientation(jpeg: Buffer, orientation: number): Buffer {
	// Big-endian TIFF with one entry: tag 0x0112 (orientation), type SHORT, count 1.
	const tiff = Buffer.from([0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, orientation, 0, 0, 0, 0, 0, 0]);
	const body = Buffer.concat([Buffer.from("Exif\0\0", "binary"), tiff]);
	const app1 = Buffer.concat([Buffer.from([0xff, 0xe1, (body.length + 2) >> 8, (body.length + 2) & 0xff]), body]);
	return Buffer.concat([jpeg.subarray(0, 2), app1, jpeg.subarray(2)]);
}

test("a large photo is sent smaller, as a JPEG, turned the way it is shown; a small one as it is", async () => {
	// Stored wide, red on the left and blue on the right; orientation 6 shows it turned a quarter clockwise.
	const [w, h] = [3000, 1000];
	const pixels = new Uint8Array(w * h * 4);
	for (let i = 0; i < w * h; i++) pixels.set(i % w < w / 2 ? [255, 0, 0, 255] : [0, 0, 255, 255], i * 4);
	const stored = new PhotonImage(pixels, w, h);
	const photo = withOrientation(Buffer.from(stored.get_bytes_jpeg(90)), 6);
	stored.free();

	const { data, mimeType } = await forSending(photo, "image/jpeg");
	assert.equal(mimeType, "image/jpeg");
	const sent = PhotonImage.new_from_byteslice(data);
	assert.deepEqual([sent.get_width(), sent.get_height()], [Math.round((h * MAX_IMAGE_SIDE) / w), MAX_IMAGE_SIDE]);
	const raw = sent.get_raw_pixels();
	const pixel = (x: number, y: number) => Array.from(raw.subarray((y * sent.get_width() + x) * 4, (y * sent.get_width() + x) * 4 + 3));
	const red = ([r, , b]: number[]) => r > 200 && b < 60;
	const blue = ([r, , b]: number[]) => b > 200 && r < 60;
	// Shown upright: the stored left (red) is now the top.
	assert.ok(red(pixel(300, 10)), `top is red: ${pixel(300, 10)}`);
	assert.ok(blue(pixel(300, MAX_IMAGE_SIDE - 10)), `bottom is blue: ${pixel(300, MAX_IMAGE_SIDE - 10)}`);
	sent.free();

	const small = Buffer.from(new PhotonImage(new Uint8Array(4 * 4 * 4).fill(200), 4, 4).get_bytes());
	assert.deepEqual(await forSending(small, "image/png"), { data: small, mimeType: "image/png" });
});

test("a photo is sent without its metadata, and unchanged otherwise", async () => {
	const image = new PhotonImage(new Uint8Array(8 * 4 * 4).fill(120), 8, 4);
	const jpeg = Buffer.from(image.get_bytes_jpeg(90));
	const png = Buffer.from(image.get_bytes());
	image.free();

	// A JPEG shown as stored: the EXIF block is cut out and every other byte is kept.
	const tagged = withOrientation(jpeg, 1);
	assert.ok(await exifr.parse(tagged));
	const sent = await forSending(tagged, "image/jpeg");
	assert.equal(sent.mimeType, "image/jpeg");
	assert.ok(sent.data.equals(jpeg));
	assert.equal(await exifr.parse(sent.data), undefined);

	// A PNG's text chunks (a place, a date, a caption) go too.
	const text = Buffer.from("Location\0Karlsruhe", "latin1");
	const type = Buffer.from("tEXt");
	const chunk = Buffer.alloc(12 + text.length);
	chunk.writeUInt32BE(text.length, 0);
	type.copy(chunk, 4);
	text.copy(chunk, 8);
	chunk.writeUInt32BE(crc32(Buffer.concat([type, text])), 8 + text.length);
	const withText = Buffer.concat([png.subarray(0, 33), chunk, png.subarray(33)]); // after the signature and IHDR
	assert.ok((await forSending(withText, "image/png")).data.equals(png));

	// A small photo shown turned cannot lose its EXIF as it is, so it is sent as a new JPEG, upright.
	const turned = await forSending(withOrientation(jpeg, 6), "image/jpeg");
	const upright = PhotonImage.new_from_byteslice(turned.data);
	assert.deepEqual([upright.get_width(), upright.get_height()], [4, 8]);
	upright.free();
	assert.equal(await exifr.parse(turned.data), undefined);
});

const model = (api: string, input: ("text" | "image")[] = ["text", "image"]) => ({ api, provider: "p", id: "m", input }) as unknown as ChatModel;

test("each API is refused only the files omo cannot send it", () => {
	assert.equal(refusal(model("google-generative-ai"), "audio/mp4"), undefined);
	assert.equal(refusal(model("google-generative-ai"), "image/heic"), undefined);
	assert.equal(refusal(model("openai-completions"), "audio/mpeg"), undefined);
	assert.equal(refusal(model("anthropic-messages"), "application/pdf"), undefined);
	assert.equal(refusal(model("openai-codex-responses"), "application/pdf"), undefined);
	assert.equal(refusal(model("anthropic-messages"), "image/png"), undefined);
	assert.match(refusal(model("anthropic-messages"), "audio/mp4") ?? "", /cannot take audio/);
	assert.match(refusal(model("openai-codex-responses"), "audio/wav") ?? "", /cannot take audio/);
	assert.match(refusal(model("openai-responses"), "image/heic") ?? "", /HEIC/);
	assert.match(refusal(model("openai-completions", ["text"]), "image/png") ?? "", /reads text only/);
	assert.equal(kindOf("application/pdf"), "document");
});

/** The request body pi-ai sends for one model, through mediaPayload, captured by a server on this machine. */
async function sent(chat: ChatModel, blocks: { data: string; mimeType: string }[]): Promise<unknown> {
	let body = "";
	const server = createServer((request, response) => {
		request.on("data", (chunk) => (body += chunk));
		request.on("end", () => {
			response.writeHead(400, { "content-type": "application/json" });
			response.end(JSON.stringify({ error: { message: "captured", type: "invalid_request_error" } }));
		});
	});
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	const runtime = await createRuntime({
		dir: temp("settings"),
		authContext: env({ OPENAI_API_KEY: "k", ANTHROPIC_API_KEY: "k", GEMINI_API_KEY: "k", OPENROUTER_API_KEY: "k" }),
		credentials: new InMemoryCredentialStore(),
	});
	const local = { ...chat, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}${new URL(chat.baseUrl).pathname.replace(/\/$/, "")}` };
	const content = [{ type: "text" as const, text: "Transcribe this file." }, ...blocks.map((b) => ({ type: "image" as const, ...b }))];
	const stream = await runtime.streamFn(local, { messages: [{ role: "user", content, timestamp: Date.now() }] } as never, { onPayload: mediaPayload, maxRetries: 0 } as never);
	for await (const _ of stream);
	server.close();
	return JSON.parse(body);
}

async function first(api: string, provider?: string): Promise<ChatModel> {
	const runtime = await createRuntime({ dir: temp("settings"), authContext: env(), credentials: new InMemoryCredentialStore() });
	const found = runtime.all().find((m) => m.api === api && m.input.includes("image") && (!provider || m.provider === provider));
	assert.ok(found, `a built-in ${api} model`);
	return found;
}

const audio = { data: "AAAA", mimeType: "audio/mpeg" };
const pdf = { data: "JVBE", mimeType: "application/pdf" };
const png = { data: "iVBO", mimeType: "image/png" };
const parts = (body: unknown, path: (b: never) => unknown[]) => JSON.stringify(path(body as never));

test("chat completions get audio as input_audio and a PDF as a file; an image stays an image", async () => {
	const body = await sent(await first("openai-completions", "openrouter"), [audio, pdf, png]);
	const content = parts(body, (b: { messages: { role: string; content: unknown[] }[] }) => b.messages.find((m) => m.role === "user")!.content);
	assert.match(content, /\{"type":"input_audio","input_audio":\{"data":"AAAA","format":"mp3"\}\}/);
	assert.match(content, /\{"type":"file","file":\{"filename":"note.pdf","file_data":"data:application\/pdf;base64,JVBE"\}\}/);
	assert.match(content, /"type":"image_url","image_url":\{"url":"data:image\/png;base64,iVBO"/);
});

test("the Responses API gets a PDF as input_file", async () => {
	const body = await sent(await first("openai-responses", "openai"), [pdf, png]);
	const input = JSON.stringify(body);
	assert.match(input, /\{"type":"input_file","filename":"note.pdf","file_data":"data:application\/pdf;base64,JVBE"\}/);
	assert.match(input, /"type":"input_image"[^}]*"image_url":"data:image\/png;base64,iVBO"/);
});

test("Anthropic gets a PDF as a document block", async () => {
	const body = await sent(await first("anthropic-messages", "anthropic"), [pdf, png]);
	const input = JSON.stringify(body);
	assert.match(input, /\{"type":"document","source":\{"type":"base64","media_type":"application\/pdf","data":"JVBE"\}/);
	assert.match(input, /\{"type":"image","source":\{"type":"base64","media_type":"image\/png","data":"iVBO"\}/);
});

test("Gemini gets audio and a PDF as inline data, as pi-ai writes it", async () => {
	const body = await sent(await first("google-generative-ai", "google"), [audio, pdf]);
	const input = JSON.stringify(body);
	assert.match(input, /\{"inlineData":\{"data":"AAAA","mimeType":"audio\/mpeg"\}\}/);
	assert.match(input, /\{"inlineData":\{"data":"JVBE","mimeType":"application\/pdf"\}\}/);
});
