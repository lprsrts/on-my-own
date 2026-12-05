// Settings and the store in a new temporary folder, however the test is run: never the person's own.
import "./isolate.ts";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { Message } from "@earendil-works/pi-ai";
import { PhotonImage } from "@silvia-odwyer/photon-node";
import { TRANSCRIBE_PROMPT } from "../src/guide.ts";
import { openWorkspace } from "../src/session.ts";
import { accept, calls, fauxSession, temp } from "./faux.ts";

// The fake model presents itself as a Gemini one, which takes audio.
const VISION = { api: "google-generative-ai", models: [{ id: "m", reasoning: true, contextWindow: 200000, input: ["text", "image"] as ("text" | "image")[] }] };
const TEXT_ONLY = { models: [{ id: "m", reasoning: true, contextWindow: 200000, input: ["text"] as "text"[] }] };
const PAGE = "$V = IR$, so if R doubles\nthe current halves";
const MEMO = "and the loop law gives the rest";

/** A small real PNG, so the photo path decodes it. */
const png = () => Buffer.from(new PhotonImage(new Uint8Array(4 * 4 * 4).fill(200), 4, 4).get_bytes());

function files() {
	const dir = temp("capture");
	const photo = join(dir, "IMG_0042.png");
	const memo = join(dir, "New Recording.m4a");
	writeFileSync(photo, png());
	writeFileSync(memo, Buffer.from("a voice memo"));
	return { photo, memo };
}

test("files are read one transcript each, kept in the store, and the note kept from them points back", async () => {
	const { session, faux, workspace } = await fauxSession({ faux: VISION });
	const { photo, memo } = files();
	let seen: { system?: Message; user?: Message } = {};
	faux.setResponses([
		(context) => {
			seen = { system: context.messages.find((m) => m.role === "system"), user: context.messages.find((m) => m.role === "user") };
			return calls(["give_transcript", { transcripts: [PAGE, MEMO] }]);
		},
	]);

	const { run, transcription } = await session.transcribe([photo, memo]);
	assert.equal(run?.outcome.kind, "done");
	assert.deepEqual(transcription?.texts, [PAGE, MEMO]);
	// The transcriber gets its own instructions and the files whole, in the order given, with their own types.
	assert.match(JSON.stringify(seen.system), /You transcribe files for on-my-own/);
	assert.ok(TRANSCRIBE_PROMPT.includes("give_transcript"));
	const content = seen.user?.role === "user" && Array.isArray(seen.user.content) ? seen.user.content : [];
	assert.deepEqual(
		content.flatMap((c) => (c.type === "image" ? [c.mimeType] : [])),
		["image/png", "audio/mp4"],
	);
	assert.match(JSON.stringify(content), /the person's own notes/);

	const recorded = workspace.ledger.events.find((e) => e.kind === "transcribed");
	assert.ok(recorded?.kind === "transcribed");
	assert.equal(recorded.of, "note");
	assert.deepEqual(recorded.files.map((f) => [f.name, f.mimeType, f.text]), [["IMG_0042.png", "image/png", PAGE], ["New Recording.m4a", "audio/mp4", MEMO]]);
	for (const f of recorded.files) assert.ok(existsSync(join(workspace.data, f.stored)));
	assert.ok(readFileSync(join(workspace.data, recorded.files[0].stored)).equals(readFileSync(photo)));

	// The person fixes one word before keeping it; the note says where it came from and that it was changed.
	faux.setResponses([calls(["judge_claim", { supports: [], contradicts: [], missing: [] }])]);
	const kept = { id: transcription!.id, text: `${PAGE}\n\n${MEMO}` };
	await session.note(kept.text.replace("halves", "is halved"), { approve: accept, from: kept });
	const note = workspace.ledger.events.find((e) => e.kind === "note");
	assert.ok(note?.kind === "note");
	assert.equal(note.from, transcription?.id);
	assert.equal(note.edited, true);
});

test("a transcript count that does not match the files is sent back to the model", async () => {
	const { session, faux } = await fauxSession({ faux: VISION });
	const { photo, memo } = files();
	faux.setResponses([calls(["give_transcript", { transcripts: [PAGE] }]), calls(["give_transcript", { transcripts: [PAGE, MEMO] }])]);
	const { transcription } = await session.transcribe([photo, memo]);
	assert.deepEqual(transcription?.texts, [PAGE, MEMO]);
	assert.equal(faux.state.callCount, 2);
});

test("a file the model cannot take is refused before anything is sent", async () => {
	const { session, faux, workspace } = await fauxSession({ faux: TEXT_ONLY });
	const { photo } = files();
	const { run, transcription } = await session.transcribe([photo]);
	assert.equal(transcription, undefined);
	assert.ok(run?.outcome.kind === "failed");
	assert.match(run.outcome.error, /reads text only/);
	assert.equal(faux.state.callCount, 0);
	assert.ok(!workspace.ledger.events.some((e) => e.kind === "transcribed"));
});

test("an image added as a source is copied into the folder, read once, and pointed at like any source", async () => {
	const { session, faux, workspace } = await fauxSession({ faux: VISION });
	const { photo } = files();
	faux.setResponses([calls(["give_transcript", { transcripts: ["Ohm's law\nV = I R for a metal at constant temperature"] }])]);

	const { rel } = await session.addFile(photo);
	assert.equal(rel, "IMG_0042.png");
	assert.ok(readFileSync(join(workspace.root, rel)).equals(readFileSync(photo)));
	const recorded = workspace.ledger.events.find((e) => e.kind === "transcribed");
	assert.ok(recorded?.kind === "transcribed" && recorded.of === "source");
	// The guide reads the text; the person is shown the image itself.
	assert.equal(readFileSync(join(workspace.room.dir, rel), "utf8"), "Ohm's law\nV = I R for a metal at constant temperature");
	const file = join(workspace.root, rel);
	assert.deepEqual(workspace.room.describe(rel), { kind: "image", label: rel, href: `file://${file}`, file });
	assert.ok(workspace.room.sources().some((s) => s.name === rel));

	// The same image again is not read again.
	await session.addFile(photo);
	assert.equal(faux.state.callCount, 1);
});

test("a PDF or text file added as a source needs no model, and a recording is not a source", async () => {
	const { session, faux, workspace } = await fauxSession({ faux: VISION });
	const dir = temp("add");
	writeFileSync(join(dir, "ohm.md"), "# Ohm\n\nV = I R.\n");
	writeFileSync(join(workspace.root, "ohm.md"), "something else\n");
	const { rel } = await session.addFile(join(dir, "ohm.md"));
	// A name taken by another file gets a name of its own; nothing in the folder is overwritten.
	assert.equal(rel, "ohm (2).md");
	assert.equal(readFileSync(join(workspace.root, "ohm.md"), "utf8"), "something else\n");
	assert.ok(workspace.room.sources().some((s) => s.name === "ohm (2).md"));
	await assert.rejects(session.addFile(files().memo), /recordings go in note mode/);
	assert.equal(faux.state.callCount, 0);
});

test("an image already in the folder and not yet read is named when the folder opens", async () => {
	const root = temp("root");
	writeFileSync(join(root, "slide.png"), png());
	writeFileSync(join(root, "notes.md"), "# Notes\n");
	const workspace = await openWorkspace({ root, data: temp("data") });
	assert.deepEqual(workspace.room.unread, ["slide.png"]);
	assert.match(workspace.notices.join("\n"), /1 image not read yet: drop it in source mode/);
});
