#!/usr/bin/env node
// Starts omo. In a checkout, such as one put on the PATH with npm link, it runs the TypeScript in src as it is, which
// Node does, so a change shows on the next start without a build. The package on npm holds only the build in dist
// (Node does not run TypeScript inside node_modules), and runs that.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const source = join(import.meta.dirname, "..", "src", "main.ts");
await import(pathToFileURL(existsSync(source) ? source : join(import.meta.dirname, "..", "dist", "main.js")).href);
