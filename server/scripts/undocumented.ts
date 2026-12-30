/** Lists the named functions without a comment saying what they do: `node scripts/undocumented.ts src [path...]`. */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";

/** The TypeScript files under a path. */
export function sourceFiles(path: string): string[] {
  if (statSync(path).isFile()) return [path];
  return readdirSync(path, { recursive: true, encoding: "utf8" })
    .filter((name) => /\.tsx?$/.test(name) && !name.includes("node_modules"))
    .map((name) => join(path, name));
}

/** The statement above which a function's comment is written; null for an unnamed callback or an empty body. */
function commentedNode(node: ts.Node): ts.Node | null {
  if ("body" in node && node.body && ts.isBlock(node.body as ts.Node) && !(node.body as ts.Block).statements.length) return null;
  if (ts.isFunctionDeclaration(node)) return node.body ? node : null;
  if (ts.isMethodDeclaration(node) || ts.isGetAccessor(node)) return node.body ? node : null;
  if (!ts.isArrowFunction(node) && !ts.isFunctionExpression(node)) return null;
  const { parent } = node;
  return ts.isVariableDeclaration(parent) && parent.initializer === node ? parent.parent.parent : null;
}

/** The named functions of a file that have no comment above them, as `file:line name`. */
export function undocumented(file: string): string[] {
  const text = readFileSync(file, "utf8");
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const missing: string[] = [];
  /** Looks at a node, then inside it. */
  function visit(node: ts.Node): void {
    const place = commentedNode(node);
    if (place && !ts.getLeadingCommentRanges(text, place.getFullStart())?.length) {
      const { line } = source.getLineAndCharacterOfPosition(place.getStart());
      missing.push(`${file}:${line + 1} ${text.slice(place.getStart()).split("\n", 1)[0]}`);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return missing;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const missing = process.argv.slice(2).flatMap(sourceFiles).flatMap(undocumented);
  console.log([...missing, `${missing.length} functions without a comment`].join("\n"));
  process.exitCode = missing.length ? 1 : 0;
}
