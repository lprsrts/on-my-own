// Settings and the store in a new temporary folder, however the test is run: never the person's own.
import "./isolate.ts";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { USER_AGENT } from "../src/identity.ts";

const read = (dir: string) => {
	const base = new URL(`../${dir}/`, import.meta.url);
	return readdirSync(base, { recursive: true, encoding: "utf8" })
		.filter((name) => name.endsWith(".ts"))
		.map((name) => ({ name: `${dir}/${name}`, text: readFileSync(new URL(name, base), "utf8") }));
};

test("the user agent names on-my-own at package.json's version", () => {
	const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
	assert.equal(USER_AGENT, `on-my-own/${version}`);
});

test("no code or dependency uses the old coding-agent package or ripgrep", () => {
	const name = ["pi", "coding", "agent"].join("-");
	const found = [...read("src"), ...read("test")].filter((f) => f.text.includes(name)).map((f) => f.name);
	assert.deepEqual(found, []);
	const { dependencies, devDependencies } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
	const packages = Object.keys({ ...dependencies, ...devDependencies });
	assert.deepEqual(packages.filter((p) => p.includes(name) || p.includes("ripgrep")), []);
});

test("nothing in src starts a process but the browser opener and the keychain lookup", () => {
	const found = read("src").filter((f) => /child_process/.test(f.text)).map((f) => f.name);
	assert.deepEqual(found.sort(), ["src/components.ts", "src/search.ts"]);
	const text = (name: string) => read("src").find((f) => f.name === name)!.text;
	assert.deepEqual(text("src/components.ts").match(/\b(spawn|exec)\w*\(/g), ["spawn("], "components.ts runs only the browser opener");
	assert.doesNotMatch(text("src/components.ts"), /shell:/);
	assert.deepEqual(text("src/search.ts").match(/\b(spawn|exec)\w*\)?\("?\w*/g), ['execFile)("security'], "search.ts runs only the keychain lookup");
});

// The one string that names pi on purpose: the other app may be what holds the sign-in port.
const NAMES_PI_APP = /another omo or pi session/;

test("no new pi-branded string in src: pi is named only in imports and comments", () => {
	const found: string[] = [];
	for (const { name, text } of read("src")) {
		text.split("\n").forEach((line, i) => {
			const code = line.replace(/^\s*(\/\/|\/?\*).*$/, "").replace(/\s\/\/ .*$/, "");
			if (/^\s*(import|export) .* from "/.test(code) || /^\s*} from "/.test(code)) return;
			for (const literal of code.match(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`/g) ?? []) {
				if (/\bpi\b|π|pi\.dev/i.test(literal) && !NAMES_PI_APP.test(literal)) found.push(`${name}:${i + 1}: ${literal}`);
			}
		});
	}
	assert.deepEqual(found, []);
});
