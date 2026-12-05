// Settings and the store in a new temporary folder, however the test is run: never the person's own.
import "./isolate.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { getPngDimensions } from "@earendil-works/pi-tui";
import { formulaImage, inlineFormulas, splitFormulas } from "../src/math.ts";

test("formulas on their own lines are cut out; a $$ without its partner stays text", () => {
	const pieces = splitFormulas("### Current\n\n$$\nI = I_{1} = I_{2}\n$$\n\nIn a series circuit.\n$$ U = R I $$");
	assert.deepEqual(
		pieces.map((p) => (p.kind === "formula" ? `F:${p.tex}` : `T:${p.text}`)),
		["T:### Current\n", "F:I = I_{1} = I_{2}", "T:\nIn a series circuit.", "F:U = R I"],
	);
	// A passage that begins inside a formula, and prose caught between two $$ lines with an empty line.
	const broken = "$$\n\nFor two conductances the current is the same, that is,\n$$\n\nV = V_{1} + V_{2} .";
	assert.deepEqual(splitFormulas(broken), [{ kind: "text", text: broken }]);
});

test("a short formula in a sentence becomes Unicode only when it can be written on one line", () => {
	assert.equal(inlineFormulas("conductances $G_{1}$ and $G_{2}$ in series"), "conductances G₁ and G₂ in series");
	assert.equal(inlineFormulas("where $I = \\frac{dQ}{dt}$ holds"), "where I = dQ/(dt) holds");
	// Nested raised text, which a character-by-character substitution garbles.
	assert.equal(inlineFormulas("so $P(z) = P_0 e^{- \\alpha z}$ falls"), "so P(z) = P₀ e^(-α z) falls");
	assert.equal(inlineFormulas("costs $5 and $6, or $7"), "costs $5 and $6, or $7");
	// Unknown commands and line breaks are left as written.
	assert.equal(inlineFormulas("see $\\notacommand{x}$ here"), "see $\\notacommand{x}$ here");
	assert.equal(inlineFormulas("see $a \\\\ b$ here"), "see $a \\\\ b$ here");
	// Named operators and upright letters are the formula's own; words and brackets renderLatex makes up are not.
	assert.equal(inlineFormulas("as $\\sin x$ and $\\lim x$ and $\\mathrm{d}x$ and $x_{\\text{max}}$"), "as sin x and lim x and dx and xₘₐₓ");
	for (const tex of ["\\overline{AB}", "\\widehat{xy}", "\\overrightarrow{AB}", "\\binom{n}{k}", "\\lim_{x \\to 0}", "\\underbrace{a}_{b}", "\\boxed{x}"]) {
		assert.equal(inlineFormulas(`see $${tex}$ here`), `see $${tex}$ here`);
	}
});

test("a formula is drawn as a PNG; Wikipedia's \\hdots is read; what MathJax cannot read gives nothing", async () => {
	const image = await formulaImage("R = \\sum_{i = 1}^{n} R_{i} = R_{1} + R_{2} \\hdots + R_{n}", "#9e9e9e");
	assert.ok(image);
	const size = getPngDimensions(Buffer.from(image.png).toString("base64"));
	assert.ok(size && size.widthPx > size.heightPx && size.heightPx > 40);
	assert.ok(image.heightEx > 4 && image.widthEx > image.heightEx);
	assert.equal(await formulaImage("\\notacommand{x}", "#9e9e9e"), undefined);
});

test("a web page keeps the LaTeX it was written with, and a formula on its own lines becomes one line", async () => {
	const { pageToMarkdown } = await import("../src/web.ts");
	const drawn = "<mrow><mi>I</mi><mo>=</mo><msub><mi>I</mi><mn>1</mn></msub><mo>=</mo><mo>⋯</mo></mrow>";
	const html = `<html><head><title>Series circuits</title></head><body><article><h1>Series circuits</h1>
<p>In a series circuit the current through every component is the same, and this page says so at some length so that the extraction keeps the paragraph as the main content.</p>
<p>Substituting Ohm's law then gives,
<math xmlns="http://www.w3.org/1998/Math/MathML" display="block" data-mw='{"name":"math","attrs":{"display":"block"},"body":{"extsrc":"I = I_1 = \\\\cdots = I_n"}}'>${drawn}</math>
which holds for the conductance <math xmlns="http://www.w3.org/1998/Math/MathML" data-mw='{"name":"math","attrs":{},"body":{"extsrc":"G_1"}}'><msub><mi>G</mi><mn>1</mn></msub></math> too.</p>
</article></body></html>`;
	const lines = (await pageToMarkdown(html, "https://example.org/series")).split("\n");
	const at = lines.indexOf("$$ I = I_1 = \\cdots = I_n $$");
	assert.ok(at > 0, lines.join("\n"));
	assert.deepEqual([lines[at - 2], lines[at - 1], lines[at + 1]], ["Substituting Ohm's law then gives,", "", ""]);
	assert.match(lines[at + 2], /^which holds for the conductance \$G_1\$ too\.$/);
});

test("lowered and raised text from a web page is written in Unicode where it can be", async () => {
	const { subSup } = await import("../src/math.ts");
	assert.equal(subSup("*I*<sub>1</sub> and 10<sup>−7</sup> H/m, N/A<sup>2</sup>"), "*I*₁ and 10⁻⁷ H/m, N/A²");
	assert.equal(subSup("R<sub>total</sub>"), "Rₜₒₜₐₗ");
	// No lowered capital B exists, so the text is kept with a mark before it.
	assert.equal(subSup("k<sub>B</sub>"), "k_B");
});

test("a web page loses its footnote marks and the spaces the extraction puts before a hyphen", async () => {
	const { pageToMarkdown } = await import("../src/web.ts");
	const html = `<html><head><title>Force</title></head><body><article><h1>Force</h1>
<p>The law describes the force between two <a href="https://example.org/current">current</a>-carrying wires, and the <i>x</i>-component of it, at some length so that the extraction keeps this paragraph as the main content.<sup id="cite_ref-1" class="reference"><a href="#cite_note-1">[1]</a></sup></p>
<ol class="references"><li id="cite_note-1"><span class="reference-text">Maxwell, Treatise.</span></li></ol>
</article></body></html>`;
	const markdown = await pageToMarkdown(html, "https://example.org/force");
	assert.match(markdown, /two current-carrying wires, and the \*x\*-component of it/);
	assert.doesNotMatch(markdown, /\[\^|Maxwell/);
});
