// Settings and the store in a new temporary folder, however the test is run: never the person's own.
import "./isolate.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { type Io, runCli } from "../src/cli.ts";
import type { Ref } from "../src/units.ts";
import { calls, fauxSession, passage, temp } from "./faux.ts";

const series = passage("series.md", "In a series circuit, the current that flows through each");
const voltageLaw = passage("kirchhoff.md", "Kirchhoff's second law");
const ohm = passage("ohm.md", "**Ohm's law** states that");

/** The CLI run in a folder, with what it wrote. */
async function run(args: string[], o: { cwd: string; data: string; config?: string }) {
	let out = "";
	let err = "";
	const io: Io = { ...o, out: (t) => (out += t), err: (t) => (err += t), config: o.config ?? temp("settings") };
	const next = await runCli(args, io);
	return { next, out, err };
}

/** A folder with a query, a passage read, a note judged and accepted, and a passage left for next. */
async function used() {
	const { workspace, session, faux } = await fauxSession();
	const ref = (p: typeof ohm) => (workspace.catalog.snap({ file: p.file, startLine: p.start_line, endLine: p.end_line }) as { ref: Ref }).ref;
	session.recordMap("Why do series resistors add?", { paths: [ref(voltageLaw), ref(ohm), ref(series)], needs: [{ passage: ref(series), needs: ref(voltageLaw) }], restates: [] });
	session.read(ref(ohm));
	session.read(ref(voltageLaw));
	faux.setResponses([calls(["judge_claim", { supports: [voltageLaw], contradicts: [], missing: [] }])]);
	await session.note("Around a loop the voltages add to zero.", { approve: async () => [] });
	await session.dispose();
	return workspace;
}

test("omo with no command, or a folder, opens the interface; --help and --version tell and exit; a wrong line is refused", async () => {
	const data = temp("data");
	const at = { cwd: temp("here"), data };
	assert.deepEqual((await run([], at)).next, { open: undefined });
	assert.deepEqual((await run(["lectures"], at)).next, { open: "lectures" });
	assert.deepEqual((await run(["./record"], at)).next, { open: "./record" });
	const help = await run(["--help"], at);
	assert.deepEqual(help.next, { exit: 0 });
	assert.match(help.out, /omo record +what you understand/);
	assert.match((await run(["-v"], at)).out, /^\d+\.\d+\.\d+\n$/);
	for (const wrong of [["--nope"], ["a", "b"], ["lectures", "--json"], ["record", "extra"]]) {
		const r = await run(wrong, at);
		assert.deepEqual(r.next, { exit: 2 }, wrong.join(" "));
		assert.ok(r.err.length > 0);
	}
	// Nothing to tell, and nothing made: no record is begun by asking.
	const none = await run(["record"], at);
	assert.deepEqual(none.next, { exit: 1 });
	assert.match(none.err, /no record yet/);
	assert.ok(!existsSync(join(data, "ledger.jsonl")));
	assert.equal((await run(["folders"], at)).out, "no folders yet\n");
});

test("omo record tells what you understand in the folder, in your own words, and what is next; history and folders tell the rest", async () => {
	const workspace = await used();
	const at = { cwd: workspace.root, data: workspace.data };
	const record = await run(["record"], at);
	assert.deepEqual(record.next, { exit: 0 });
	assert.match(record.out, /^What I understand in omo-root-\w+ {2}\S+\n\nUnderstood\n {2}Kirchhoff's voltage law \(kirchhoff\)\n {4}kirchhoff\.md:\d+\n {4}in your words: "Around a loop the voltages add to zero\."\n\nRead, not yet in your own words\n {2}Ohm's law states that .* \(ohm\)\n {4}ohm\.md:\d+\n\nNext\n {2}In a series circuit.* \(series\)\n {4}series\.md:\d+\n {4}on the way to: "Why do series resistors add\?"\n$/);

	const asJson = JSON.parse((await run(["record", "--json"], at)).out);
	assert.equal(asJson.length, 1);
	assert.deepEqual(Object.keys(asJson[0].passages), ["understood", "read", "restated", "faded", "contradicted", "next", "unread"]);
	assert.equal(asJson[0].passages.understood[0].inYourWords[0].note, "Around a loop the voltages add to zero.");
	assert.deepEqual(asJson[0].passages.next[0].onTheWayTo, ["Why do series resistors add?"]);

	// From anywhere else, with --folder; a folder omo has no record of is refused.
	const elsewhere = { cwd: temp("elsewhere"), data: workspace.data };
	assert.equal((await run(["record", "--folder", workspace.root], elsewhere)).out, record.out);
	assert.deepEqual((await run(["record", "--folder", temp("unknown")], elsewhere)).next, { exit: 1 });
	// Outside every folder it knows, it tells of all of them.
	assert.equal((await run(["record"], elsewhere)).out, record.out);

	const history = JSON.parse((await run(["history", "--json"], at)).out);
	assert.deepEqual(history[0].queries.map((q: { query: string; read: number; notes: number; toRead: number }) => [q.query, q.read, q.notes, q.toRead]), [["Why do series resistors add?", 2, 1, 1]]);
	assert.match((await run(["history"], at)).out, /\d{4}-\d\d-\d\d {2}Why do series resistors add\? · 2 read, 1 note, 1 to read/);

	const folders = JSON.parse((await run(["folders", "--json"], at)).out);
	assert.deepEqual(folders.map((f: { there: boolean; queries: number; read: number; notes: number }) => [f.there, f.queries, f.read, f.notes]), [[true, 1, 2, 1]]);
	assert.ok(folders[0].bytes > 0);
});

test("omo export writes the vault where asked, and remembers the place for the next time", async () => {
	const workspace = await used();
	const config = temp("settings");
	const vault = temp("vault");
	const at = { cwd: temp("elsewhere"), data: workspace.data, config };
	const first = await run(["export", vault, "--json"], at);
	assert.deepEqual(first.next, { exit: 0 });
	assert.equal(JSON.parse(first.out).passages, 3);
	assert.equal(JSON.parse(readFileSync(join(config, "config.json"), "utf8")).exportTo, vault);
	const again = await run(["export"], at);
	assert.match(again.out, /^exported to .* · 1 folder, 3 sources, 3 passages, 1 query, 1 note, 0 page images\n$/);
});

test("omo completion prints the tab completion script for zsh or bash, by name or by $SHELL, and it completes in bash", async () => {
	const at = { cwd: temp("here"), data: temp("data") };
	const zsh = await run(["completion", "zsh"], at);
	assert.match(zsh.out, /^#compdef omo\n/);
	let byShell = "";
	assert.deepEqual(await runCli(["completion"], { ...at, shell: "/bin/zsh", out: (t) => (byShell += t), err: () => {} }), { exit: 0 });
	assert.equal(byShell, zsh.out);
	const fish = await run(["completion", "fish"], at);
	assert.deepEqual(fish.next, { exit: 2 });
	assert.match(fish.err, /zsh or bash/);
	const script = join(temp("completion"), "omo");
	writeFileSync(script, zsh.out);
	if (existsSync("/bin/zsh")) execFileSync("/bin/zsh", ["-n", script]);

	const bash = (await run(["completion", "bash"], at)).out;
	writeFileSync(script, bash);
	const folder = temp("sources");
	mkdirSync(join(folder, "lectures"));
	const complete = (...words: string[]) =>
		execFileSync("bash", ["-c", `source "$1"; shift; COMP_WORDS=("$@"); COMP_CWORD=$(( $# - 1 )); _omo; printf '%s\\n' "\${COMPREPLY[@]}"`, "-", script, ...words], { cwd: folder, encoding: "utf8" })
			.split("\n")
			.filter(Boolean);
	assert.deepEqual(complete("omo", ""), ["record", "history", "folders", "export", "completion", "help", "lectures"]);
	assert.deepEqual(complete("omo", "re"), ["record"]);
	assert.deepEqual(complete("omo", "record", "-"), ["--folder", "--all", "--json"]);
	assert.deepEqual(complete("omo", "history", "--folder", "l"), ["lectures"]);
	assert.deepEqual(complete("omo", "export", ""), ["lectures"]);
	assert.deepEqual(complete("omo", "completion", ""), ["zsh", "bash"]);
});
