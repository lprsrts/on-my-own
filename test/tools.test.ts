// Settings and the store in a new temporary folder, however the test is run: never the person's own.
import "./isolate.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { fileTools, findTool, grepTool, lsTool, MAX_BYTES, readTool } from "../src/tools.ts";

const tempDir = () => mkdtempSync(join(tmpdir(), "omo-tools-"));

function folder(files: Record<string, string | Buffer>): string {
	const root = tempDir();
	for (const [path, content] of Object.entries(files)) {
		mkdirSync(dirname(join(root, path)), { recursive: true });
		writeFileSync(join(root, path), content);
	}
	return root;
}

async function run(tool: AgentTool, params: object, signal?: AbortSignal): Promise<string> {
	const result = await tool.execute("id", params as never, signal);
	assert.equal(result.details, undefined);
	const [block] = result.content;
	assert.equal(block?.type, "text");
	return block.type === "text" ? block.text : "";
}

const lines = (n: number, make = (i: number) => `line ${i}`) => Array.from({ length: n }, (_, i) => make(i + 1)).join("\n");

test("the file tools are read, grep, find and ls, named by their labels", () => {
	const tools = fileTools(tempDir());
	assert.deepEqual(tools.map((t) => t.name), ["read", "grep", "find", "ls"]);
	assert.deepEqual(tools.map((t) => t.label), ["read", "grep", "find", "ls"]);
});

test("read numbers lines and pages through a file", async () => {
	const root = folder({ "a.md": "one\ntwo\nthree\n", "sub/b.md": "x" });
	const read = readTool(root);
	assert.equal(await run(read, { path: "a.md" }), "1\tone\n2\ttwo\n3\tthree");
	assert.equal(await run(read, { path: "@a.md", offset: 2 }), "2\ttwo\n3\tthree");
	assert.equal(await run(read, { path: "a.md", limit: 1 }), "1\tone\n\n[2 more lines in file. Use offset=2 to continue.]");
	assert.equal(await run(read, { path: "a.md", offset: 2, limit: 5 }), "2\ttwo\n3\tthree");
	await assert.rejects(run(read, { path: "a.md", offset: 4 }), { message: "Offset 4 is beyond end of file (3 lines total)" });
	await assert.rejects(run(read, { path: "nope.md" }), { message: "Path not found: nope.md" });
	await assert.rejects(run(read, { path: "sub" }), { message: "Not a file: sub" });
});

test("read truncates by lines, by bytes, and refuses a first line over the byte limit", async () => {
	const root = folder({
		"long.md": lines(2500),
		"wide.md": lines(100, () => "x".repeat(1000)),
		"huge.md": `short\n${"y".repeat(MAX_BYTES + 10)}\n`,
	});
	const read = readTool(root);
	const long = await run(read, { path: "long.md" });
	assert.ok(long.endsWith("2000\tline 2000\n\n[Showing lines 1-2000 of 2500. Use offset=2001 to continue.]"), long.slice(-200));
	const wide = await run(read, { path: "wide.md" });
	assert.equal(wide.slice(wide.lastIndexOf("\n\n")), "\n\n[Showing lines 1-51 of 100 (50.0KB limit). Use offset=52 to continue.]");
	assert.equal(await run(read, { path: "huge.md", offset: 2 }), "[Line 2 is 50.0KB, exceeds 50.0KB limit and cannot be shown.]");
});

test("every tool stays inside its folder", async () => {
	const outside = folder({ "secret.md": "resistance secret" });
	const root = folder({ "notes/ohm.md": "Voltage is current times resistance." });
	symlinkSync(join(outside, "secret.md"), join(root, "link.md"));
	symlinkSync(outside, join(root, "away"));
	for (const tool of fileTools(root)) {
		for (const path of ["../x", join(outside, "secret.md"), "link.md", "away", "@../x"]) {
			const params = tool.name === "read" ? { path } : { path, pattern: "*" };
			await assert.rejects(run(tool, params), { message: `${path} is outside the folder` }, `${tool.name} ${path}`);
		}
	}
	assert.equal(await run(grepTool(root), { pattern: "resistance" }), "notes/ohm.md:1: Voltage is current times resistance.");
	assert.equal(await run(findTool(root), { pattern: "*.md" }), "notes/ohm.md");
	assert.equal(await run(lsTool(root), {}), "notes/");
	assert.equal(await run(readTool(root), { path: join(root, "notes/ohm.md") }), "1\tVoltage is current times resistance.");
});

test("grep finds lines with context, limits, globs, literals and case", async () => {
	const root = folder({
		"notes/ohm.md": "Voltage is current times resistance.\nP = U * I\nunrelated\nResistance again\n",
		"notes/watt.txt": "power a.b\npower axb\n",
		"node_modules/x.md": "resistance",
		".hidden.md": "resistance hidden",
		"bin.dat": Buffer.from([0x72, 0x65, 0x73, 0x00, 0x72, 0x65, 0x73]),
		"wide.md": `${"r".repeat(600)}\n`,
		"crlf.md": "first\r\nsecond resistance\r\n",
	});
	const grep = grepTool(root);
	assert.equal(await run(grep, { pattern: "resistance" }), [
		".hidden.md:1: resistance hidden",
		"crlf.md:2: second resistance",
		"notes/ohm.md:1: Voltage is current times resistance.",
	].join("\n"));
	assert.equal(await run(grep, { pattern: "resistance", ignoreCase: true, path: "notes" }), "ohm.md:1: Voltage is current times resistance.\nohm.md:4: Resistance again");
	assert.equal(await run(grep, { pattern: "U * I", literal: true, path: "@notes/ohm.md" }), "ohm.md:2: P = U * I");
	// A leading inline flag, as ripgrep takes it.
	assert.equal(await run(grep, { pattern: "(?i)resistance|watt", path: "notes" }), "ohm.md:1: Voltage is current times resistance.\nohm.md:4: Resistance again");
	assert.equal(await run(grep, { pattern: "a.b", literal: true }), "notes/watt.txt:1: power a.b");
	assert.equal(await run(grep, { pattern: "a.b" }), "notes/watt.txt:1: power a.b\nnotes/watt.txt:2: power axb");
	assert.equal(await run(grep, { pattern: "P =", context: 1 }), [
		"notes/ohm.md-1- Voltage is current times resistance.",
		"notes/ohm.md:2: P = U * I",
		"notes/ohm.md-3- unrelated",
	].join("\n"));
	assert.equal(await run(grep, { pattern: "power", glob: "*.txt" }), "notes/watt.txt:1: power a.b\nnotes/watt.txt:2: power axb");
	assert.equal(await run(grep, { pattern: "power", glob: "!*.txt" }), "No matches found");
	assert.equal(await run(grep, { pattern: "esistance", glob: "./notes/*.md" }), "notes/ohm.md:1: Voltage is current times resistance.\nnotes/ohm.md:4: Resistance again");
	assert.equal(
		await run(grep, { pattern: "^r+$" }),
		`wide.md:1: ${"r".repeat(500)}... [truncated]\n\n[Some lines truncated to 500 chars. Use read tool to see full lines]`,
	);
	assert.equal(await run(grep, { pattern: "nothing here" }), "No matches found");
	await assert.rejects(run(grep, { pattern: "(" }), /^Error: Invalid pattern: /);
	await assert.rejects(run(grep, { pattern: "x", path: "missing" }), { message: "Path not found: missing" });
});

test("grep stops at its limit, keeps the last match's context, and says so only when more matches exist", async () => {
	const root = folder({ "a.md": "hit 1\nhit 2\ngap\nhit 4\n", "b.md": "hit b\n" });
	const grep = grepTool(root);
	assert.equal(
		await run(grep, { pattern: "hit", limit: 1, context: 1 }),
		"a.md:1: hit 1\na.md-2- hit 2\n\n[1 matches limit reached. Use limit=2 for more, or refine pattern]",
	);
	assert.equal(
		await run(grep, { pattern: "hit", limit: 3 }),
		"a.md:1: hit 1\na.md:2: hit 2\na.md:4: hit 4\n\n[3 matches limit reached. Use limit=6 for more, or refine pattern]",
	);
	assert.equal(await run(grep, { pattern: "hit", limit: 4 }), "a.md:1: hit 1\na.md:2: hit 2\na.md:4: hit 4\nb.md:1: hit b");
	const many = folder({ "many.md": lines(3000, (i) => `hit ${i} ${"z".repeat(40)}`) });
	const big = await run(grepTool(many), { pattern: "hit", limit: 3000 });
	assert.ok(big.endsWith("\n\n[50.0KB limit reached]"), big.slice(-100));
});

test("find matches globs at any depth, sorted, with a result limit", async () => {
	const root = folder({ "b.md": "", "a/c.md": "", "_web/x/d.md": "", "node_modules/e.md": "", "f.txt": "" });
	const find = findTool(root);
	assert.equal(await run(find, { pattern: "*.md" }), "_web/x/d.md\na/c.md\nb.md");
	assert.equal(await run(find, { pattern: "_web/**/*.md" }), "_web/x/d.md");
	assert.equal(await run(find, { pattern: "/b.md" }), "b.md");
	assert.equal(await run(find, { pattern: "*.md", path: "a" }), "c.md");
	assert.equal(await run(find, { pattern: "*.md", limit: 2 }), "_web/x/d.md\na/c.md\n\n[2 results limit reached. Use limit=4 for more, or refine pattern]");
	assert.equal(await run(find, { pattern: "*.md", limit: 3 }), "_web/x/d.md\na/c.md\nb.md");
	assert.equal(await run(find, { pattern: "*.pdf" }), "No files found matching pattern");
	await assert.rejects(run(find, { pattern: "*", path: "missing" }), { message: "Path not found: missing" });
	// A pattern may not climb out of the folder, so nothing outside it is walked.
	await assert.rejects(run(find, { pattern: "../**" }), /leaves the folder/);
	await assert.rejects(run(find, { pattern: "a/../../*.md" }), /leaves the folder/);
	await assert.rejects(run(find, { pattern: "{..,x}/*" }), /leaves the folder/);
	await assert.rejects(run(find, { pattern: "{a/..,b}/../*" }), /leaves the folder/);
});

test("ls lists a folder sorted, with dotfiles and '/' after folders", async () => {
	const root = folder({ "B.md": "", "a.md": "", ".dot": "", "sub/x.md": "" });
	mkdirSync(join(root, "empty"));
	const ls = lsTool(root);
	assert.equal(await run(ls, {}), ".dot\na.md\nB.md\nempty/\nsub/");
	assert.equal(await run(ls, { path: "sub" }), "x.md");
	assert.equal(await run(ls, { path: "empty" }), "(empty directory)");
	assert.equal(await run(ls, { limit: 2 }), ".dot\na.md\n\n[2 entries limit reached. Use limit=4 for more]");
	await assert.rejects(run(ls, { path: "a.md" }), { message: "Not a directory: a.md" });
	await assert.rejects(run(ls, { path: "missing" }), { message: "Path not found: missing" });
});

test("an aborted call stops, and nothing is spawned", async () => {
	const root = folder({ "a.md": "resistance" });
	const signal = AbortSignal.abort();
	for (const tool of fileTools(root)) {
		await assert.rejects(run(tool, { path: "a.md", pattern: "x" }, signal), { message: "Operation aborted" });
	}
	const path = process.env.PATH;
	process.env.PATH = "";
	try {
		assert.equal(await run(grepTool(root), { pattern: "resistance" }), "a.md:1: resistance");
		assert.equal(await run(findTool(root), { pattern: "*.md" }), "a.md");
	} finally {
		process.env.PATH = path;
	}
});
