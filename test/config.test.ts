// Settings and the store in a new temporary folder, however the test is run: never the person's own.
import "./isolate.ts";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { configDir, dataDir, deviceId, readConfig, updateConfig, writeConfig } from "../src/config.ts";

const NAMES = ["OMO_DIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME"] as const;

/** configDir() and dataDir() under these variables only; the others unset. */
function dirsWith(env: Partial<Record<(typeof NAMES)[number], string>>) {
	const saved = Object.fromEntries(NAMES.map((name) => [name, process.env[name]]));
	try {
		for (const name of NAMES) {
			if (env[name] === undefined) delete process.env[name];
			else process.env[name] = env[name];
		}
		return { settings: configDir(), store: dataDir() };
	} finally {
		for (const [name, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	}
}

test("OMO_DIR holds the settings and, in data/, the store, whatever the XDG variables say", () => {
	assert.deepEqual(dirsWith({ OMO_DIR: "/o", XDG_CONFIG_HOME: "/c", XDG_DATA_HOME: "/d" }), { settings: "/o", store: "/o/data" });
	assert.deepEqual(dirsWith({ OMO_DIR: "relative" }), { settings: resolve("relative"), store: join(resolve("relative"), "data") });
});

test("absolute XDG folders hold omo's settings and store", () => {
	assert.deepEqual(dirsWith({ XDG_CONFIG_HOME: "/c", XDG_DATA_HOME: "/d" }), { settings: "/c/omo", store: "/d/omo" });
	assert.deepEqual(dirsWith({ XDG_CONFIG_HOME: "/c" }), { settings: "/c/omo", store: join(homedir(), ".omo", "data") });
	assert.deepEqual(dirsWith({ XDG_DATA_HOME: "/d" }), { settings: join(homedir(), ".omo"), store: "/d/omo" });
});

test("without them, or with relative XDG folders, both are in ~/.omo", () => {
	const fallback = { settings: join(homedir(), ".omo"), store: join(homedir(), ".omo", "data") };
	assert.deepEqual(dirsWith({}), fallback);
	assert.deepEqual(dirsWith({ XDG_CONFIG_HOME: "config", XDG_DATA_HOME: "share" }), fallback);
});

test("updateConfig keeps the fields it does not change, in an owner-only file", () => {
	const dir = join(mkdtempSync(join(tmpdir(), "omo-config-")), "settings");
	assert.deepEqual(readConfig(dir), {});
	writeConfig({ theme: "dark", models: { map: "a/b" }, outside: true }, dir);
	const updated = updateConfig((c) => {
		c.defaultModel = "p/m";
		c.defaultThinking = "high";
	}, dir);
	const expected = { theme: "dark", models: { map: "a/b" }, outside: true, defaultModel: "p/m", defaultThinking: "high" };
	assert.deepEqual(updated, expected);
	assert.deepEqual(readConfig(dir), expected);
	assert.equal(readFileSync(join(dir, "config.json"), "utf8"), `${JSON.stringify(expected, null, "\t")}\n`);
	assert.equal(statSync(join(dir, "config.json")).mode & 0o777, 0o600);
	assert.equal(statSync(dir).mode & 0o777, 0o700);
	assert.deepEqual(readdirSync(dir), ["config.json"]);
});

test("deviceId is made once, stored, and kept", () => {
	const dir = mkdtempSync(join(tmpdir(), "omo-config-"));
	writeConfig({ theme: "light" }, dir);
	const id = deviceId(dir);
	assert.match(id, /^[0-9a-f-]{36}$/);
	assert.equal(deviceId(dir), id);
	assert.deepEqual(readConfig(dir), { theme: "light", deviceId: id });
});
