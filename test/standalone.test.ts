// Settings and the store in a new temporary folder, however the test is run: never the person's own.
import "./isolate.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";

test("omo starts and searches on a machine without rg or fd, and writes only in its own folder", () => {
	const home = mkdtempSync(join(tmpdir(), "omo-home-"));
	// A PATH with node alone, so neither rg nor fd can be found on it.
	const bin = join(home, "bin");
	mkdirSync(bin);
	symlinkSync(process.execPath, join(bin, "node"));
	const env: NodeJS.ProcessEnv = { HOME: home, PATH: bin, TERM: "dumb" };
	const out = execFileSync(join(bin, "node"), [join(import.meta.dirname, "standalone-child.ts")], { env, encoding: "utf8" });
	const { grep, find, read } = JSON.parse(out) as { grep: string; find: string; read: string };
	assert.match(grep, /ohm\.md:1: Voltage is current times resistance\./);
	assert.match(find, /notes\/ohm\.md/);
	assert.equal(read, "1\tVoltage is current times resistance.");
	const all = readdirSync(home, { recursive: true, encoding: "utf8" });
	assert.deepEqual(all.filter((name) => basename(name) === ".pi"), [], "no pi folder anywhere under the home folder");
	assert.ok(existsSync(join(home, ".omo")), "omo's own folder is used");
	assert.deepEqual(readdirSync(home).sort(), [".omo", "bin", "sources"]);
	assert.deepEqual(readdirSync(join(home, "sources")), ["notes"], "nothing is written into the sources folder");
});
