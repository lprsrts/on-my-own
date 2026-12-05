// Settings and the store in a new temporary folder, however the test is run: never the person's own.
import "./isolate.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { cleanLabel, labelContext, parseLabels, ROW_MAX, TITLE_MAX } from "../src/labels.ts";
import { fauxSession } from "./faux.ts";

const request = {
	note: "point-wise particles mean the mass Newton defined has no particular volume",
	groups: [{ heading: "says the same as your note", texts: ["- idealerweise als punktförmige Teilchen", "Sein Impuls beträgt p = mv."] }],
};
const answer = {
	title: "Do these say what you said about volume?",
	rows: [
		{ agree: "says particles are points", disagree: "doesn't say particles are points" },
		{ agree: "says mass has no volume", disagree: "doesn't say mass has no volume" },
	],
};

test("a label is one short line, without the quotes a model may put round it, or nothing", () => {
	assert.equal(cleanLabel('  "Do these say what you said about volume?"  ', TITLE_MAX), "Do these say what you said about volume?");
	assert.equal(cleanLabel("“Is this your point particle?”", TITLE_MAX), "Is this your point particle?");
	for (const bad of ["", "Two\nlines?", "x".repeat(TITLE_MAX + 1), 3, undefined]) assert.equal(cleanLabel(bad, TITLE_MAX), undefined);
	// What the model is given: the person's note and the passages, numbered in order under their fixed headings.
	const content = labelContext(request).messages[0].content as string;
	assert.match(content, /Their note:\npoint-wise particles/);
	assert.match(content, /says the same as your note:\n1\. - idealerweise[^\n]*\n2\. Sein Impuls/);
	// Told how many rows: a model left to count writes one per idea, runs out of room and gives none.
	assert.match(content, /with exactly 2 rows, one for each numbered passage:$/);
});

test("the model's answer gives a title and every row's words, or only what fits", () => {
	assert.deepEqual(parseLabels(JSON.stringify(answer), 2), answer);
	assert.deepEqual(parseLabels(`\`\`\`json\n${JSON.stringify(answer)}\n\`\`\``, 2), answer);
	// Rows are all or nothing: one missing, or one too long, and every row keeps its fixed words.
	assert.deepEqual(parseLabels(JSON.stringify(answer), 3), { title: answer.title });
	const long = { ...answer, rows: [answer.rows[0], { agree: "y".repeat(ROW_MAX + 1), disagree: "no" }] };
	assert.deepEqual(parseLabels(JSON.stringify(long), 2), { title: answer.title });
	assert.deepEqual(parseLabels(JSON.stringify({ rows: answer.rows }), 2), { rows: answer.rows });
	assert.deepEqual(parseLabels("Do these say what you said?", 2), {});
});

test("labels are written by the notes model, asked once for the same request; with labels off there are none", async () => {
	const { session, faux } = await fauxSession({ labels: true });
	faux.setResponses([fauxAssistantMessage(JSON.stringify(answer))]);
	assert.deepEqual(await session.labels(request), answer);
	// Asked again, they are the same labels, without another call (none is scripted).
	assert.deepEqual(await session.labels(request), answer);
	assert.equal(session.usage().calls, 1);
	await session.dispose();

	const off = await fauxSession();
	assert.deepEqual(await off.session.labels(request), {});
	await off.session.dispose();
});
