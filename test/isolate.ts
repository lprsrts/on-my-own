// Loaded before every test file: settings and the store go to a new temporary folder, so no test can reach the
// person's own, even by default.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.OMO_DIR = mkdtempSync(join(tmpdir(), "omo-test-"));
