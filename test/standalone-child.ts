// Run by standalone.test.ts in a child process whose home folder is empty: omo's start, as main.ts does it, then a
// search with the guide's grep and find tools. Prints what the tools returned.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { configDir, dataDir } from "../src/config.ts";
import { createRuntime } from "../src/models.ts";
import { createSession, openWorkspace } from "../src/session.ts";
import { fileTools } from "../src/tools.ts";
import { startTui } from "../src/tui.ts";
import { FakeTerminal } from "./fake-terminal.ts";

const root = join(process.env.HOME!, "sources");
mkdirSync(join(root, "notes"), { recursive: true });
writeFileSync(join(root, "notes", "ohm.md"), "Voltage is current times resistance.\n");

const workspace = await openWorkspace({ root, data: dataDir() });
const session = createSession({ workspace, runtime: await createRuntime({ dir: configDir() }), configDir: configDir() });
const { tui } = startTui({ session, onQuit: () => {}, terminal: new FakeTerminal() });
tui.render(100);

const tools = fileTools(workspace.room.dir);
const run = async (name: string, params: object) => {
	const result = await tools.find((t) => t.name === name)!.execute("call", params);
	return result.content.map((c) => (c.type === "text" ? c.text : "")).join("");
};
console.log(JSON.stringify({ grep: await run("grep", { pattern: "resistance" }), find: await run("find", { pattern: "*.md" }), read: await run("read", { path: "notes/ohm.md" }) }));
tui.stop();
await session.dispose();
process.exit(0);
