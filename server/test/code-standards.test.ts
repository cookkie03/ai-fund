/** The rules of docs/code-standards.md that a program can check. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { sourceFiles, undocumented } from "../scripts/undocumented.ts";

const SERVER = join(import.meta.dirname, "..");

test("every function has a comment that says what it does", () => {
  const server = ["src", "test", "dev", "scripts"].flatMap((folder) => sourceFiles(join(SERVER, folder)));
  // ds/ui holds the shadcn/ui components as their authors publish them.
  const cockpit = ["src", "e2e"].flatMap((folder) => sourceFiles(join(SERVER, "../frontend", folder)))
    .filter((file) => !file.includes("/src/ds/ui/"));
  const files = [...server, ...cockpit];
  assert.ok(files.length > 100);
  assert.deepEqual(files.flatMap(undocumented), []);
});

test("no error is thrown away: an empty catch says at least why", () => {
  const silent = sourceFiles(join(SERVER, "src")).filter((file) =>
    /catch\s*(\(\w+\))?\s*\{\s*\}|\.catch\(\(\) => \{\s*\}\)/.test(readFileSync(file, "utf8")));
  assert.deepEqual(silent, []);
});
