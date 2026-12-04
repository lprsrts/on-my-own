// Labels a model writes for a question put to the person, in the person's own terms: the question's title ("Do these
// say what you said about volume?") and the words on each row, as they read agreed with and not ("says mass has no
// volume" / "doesn't say mass has no volume"). A label only asks or names what is being chosen; it never explains or
// says whether the person is right. What it refers to is shown beside it: the person's words and the sources' own
// text. Fixed words are shown until the labels come, and stay for any label that is late, empty or too long.
import type { Context } from "@earendil-works/pi-ai";
import type { ChatModel } from "./models.ts";

/** Most characters of a title shown; the model is asked for fewer, so one a little over is still shown. */
export const TITLE_MAX = 80;
const TITLE_ASKED = 56;
/** Most characters of a row's words shown; the model is asked for fewer, so one a little over is still shown. */
export const ROW_MAX = 60;
const ROW_ASKED = 40;

/** What labels are written for: a note's judgement, with the passages under each of its fixed headings. */
export interface LabelRequest {
	note: string;
	groups: { heading: string; texts: string[] }[];
}

/** What came back usable: the title, and the words of every row in the order of the request's passages. */
export interface Labels {
	title?: string;
	rows?: { agree: string; disagree: string }[];
}

const SYSTEM = `You write the labels of one question in a study app. The person wrote a note in their own words.
Passages from their sources were matched to it, under headings that say how each relates to the note. For each
passage the person chooses to agree or disagree with the match. You write, as one JSON object:

- "language": the language their note is written in. Every label is in this language, even where the passages are
  in another.
- "title": the question above the choice, asking whether these passages are what they meant, naming the idea from
  their note in a word or two of their own. At most 8 words and ${TITLE_ASKED} characters.
- "rows": one per passage, in the order given. "agree" says what the passage does with their idea, starting with a
  verb: "says mass has no volume", "says voltages add, not share", "adds that V = IR". "disagree" is the same
  negated: "doesn't say mass has no volume", "doesn't contradict your note", "isn't needed for your note". At most
  ${ROW_ASKED} characters each, never starting with "you".

Never explain, teach, say whether they are right, or name any program or model.
Answer with the JSON object only: {"language": "...", "title": "...", "rows": [{"agree": "...", "disagree": "..."}]}`;

export function labelContext(request: LabelRequest): Context {
	let n = 0;
	const groups = request.groups.map((g) => `${g.heading}:\n${g.texts.map((t) => `${++n}. ${t}`).join("\n")}`).join("\n\n");
	// Told the count: a model left to it writes a row per idea in a passage, not one per passage.
	const rows = n === 1 ? "exactly 1 row" : `exactly ${n} rows, one for each numbered passage`;
	return {
		systemPrompt: SYSTEM,
		messages: [{ role: "user", content: `Their note:\n${request.note}\n\n${groups}\n\nThe labels, in the language of their note, with ${rows}:`, timestamp: Date.now() }],
	};
}

/** A label made one line, without the quotes a model may put round it; nothing if it is empty or longer than `max`. */
export function cleanLabel(raw: unknown, max: number): string | undefined {
	if (typeof raw !== "string") return undefined;
	const line = raw
		.trim()
		.replace(/^["'“”‘’«»]+|["'“”‘’«»]+$/g, "")
		.trim();
	if (!line || line.includes("\n") || line.length > max) return undefined;
	return line;
}

/** The labels in a model's answer. The rows are used only when every row of the request is there and fits. */
export function parseLabels(text: string, rows: number): Labels {
	let answer: { title?: unknown; rows?: unknown };
	try {
		answer = JSON.parse(text.trim().replace(/^```(?:json)?\s*|\s*```$/g, ""));
	} catch {
		return {};
	}
	const labels: Labels = {};
	const title = cleanLabel(answer?.title, TITLE_MAX);
	if (title) labels.title = title;
	if (Array.isArray(answer?.rows) && answer.rows.length === rows) {
		const words = answer.rows.map((r: { agree?: unknown; disagree?: unknown }) => ({ agree: cleanLabel(r?.agree, ROW_MAX), disagree: cleanLabel(r?.disagree, ROW_MAX) }));
		if (words.every((w) => w.agree && w.disagree)) labels.rows = words as { agree: string; disagree: string }[];
	}
	return labels;
}

export interface LabelCost {
	input: number;
	output: number;
	cost: number;
}

/** Writes the labels with `model`, asking for one answer as alike as the model gives for the same request. */
export async function writeLabels(
	complete: (model: ChatModel, context: Context, options: { maxTokens: number; temperature: number; signal: AbortSignal }) => Promise<{ content: { type: string; text?: string }[]; usage: { input: number; output: number; cacheRead: number; cacheWrite: number; cost: { total: number } }; stopReason: string }>,
	model: ChatModel,
	request: LabelRequest,
	signal: AbortSignal,
): Promise<{ labels: Labels; usage: LabelCost }> {
	const rows = request.groups.reduce((sum, g) => sum + g.texts.length, 0);
	const message = await complete(model, labelContext(request), { maxTokens: 200 + 60 * rows, temperature: 0, signal });
	const u = message.usage;
	const usage = { input: u.input + u.cacheRead + u.cacheWrite, output: u.output, cost: u.cost.total };
	if (message.stopReason !== "stop") return { labels: {}, usage };
	const text = message.content.flatMap((c) => (c.type === "text" && c.text ? [c.text] : [])).join("");
	return { labels: parseLabels(text, rows), usage };
}
