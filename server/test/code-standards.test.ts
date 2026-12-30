/** The rules of docs/code-standards.md that a program can check. */
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { sourceFiles, undocumented } from "../scripts/undocumented.ts";

const SERVER = join(import.meta.dirname, "..");

test("every function has a comment that says what it does", () => {
  const files = ["src", "test", "scripts"].flatMap((folder) => sourceFiles(join(SERVER, folder)));
  assert.ok(files.length > 100);
  assert.deepEqual(files.flatMap(undocumented), []);
});
