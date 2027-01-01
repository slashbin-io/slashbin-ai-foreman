#!/usr/bin/env node
/**
 * Lists the Foreman's own wording, from its source, in dist/activity/wording.json: each text as the fixed pieces between
 * its variable parts. src/activity/wording.ts sends a log message as that wording only, so
 * nothing a message quotes can leave the machine (docs/activity.md). Runs in `npm run build`.
 */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
/** Letters a wording needs in all: less would fit any message and say nothing. */
const MIN_LETTERS = 8;
const letters = (pieces) => pieces.join("").replace(/[^\p{L}]/gu, "").length;
/** Wording that one call can choose between is listed in full, up to this many; past it the choice is a variable part. */
const MAX_CHOICES = 32;

/** The const a name stands for, looked up through the blocks around its use. */
function constOf(id) {
  for (let scope = id.parent; scope; scope = scope.parent) {
    for (const s of scope.statements ?? []) {
      if (!ts.isVariableStatement(s) || !(s.declarationList.flags & ts.NodeFlags.Const)) continue;
      for (const d of s.declarationList.declarations) if (ts.isIdentifier(d.name) && d.name.text === id.text) return d.initializer;
    }
    // A parameter of the same name hides any const further out.
    if (scope.parameters?.some((p) => p.name.getText() === id.text)) return undefined;
  }
  return undefined;
}

const VARIABLE = [["", ""]];
const join2 = (a, b) => (a.length * b.length > MAX_CHOICES ? undefined : a.flatMap((x) => b.map((y) => [...x.slice(0, -1), x.at(-1) + y[0], ...y.slice(1)])));
/** Every wording an expression can produce, each a list of fixed pieces with a variable part between two of them. */
function wordings(e, depth = 0) {
  if (!e || depth > 12) return VARIABLE;
  const next = (x) => wordings(x, depth + 1);
  if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) return [[e.text]];
  if (ts.isParenthesizedExpression(e) || ts.isAsExpression(e)) return next(e.expression);
  if (ts.isConditionalExpression(e)) { const all = [...next(e.whenTrue), ...next(e.whenFalse)]; return all.length > MAX_CHOICES ? VARIABLE : all; }
  if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const a = next(e.left), b = next(e.right);
    return join2(a, b) ?? VARIABLE;
  }
  if (ts.isTemplateExpression(e)) {
    let all = [[e.head.text]];
    for (const s of e.templateSpans) all = join2(join2(all, next(s.expression)) ?? join2(all, VARIABLE) ?? VARIABLE, [[s.literal.text]]);
    return all;
  }
  if (ts.isIdentifier(e)) { const c = constOf(e); return c ? next(c) : VARIABLE; }
  return VARIABLE;
}

const found = new Map();
/** Every text in the source, since a message is often put together far from the call that logs it. */
function visit(node) {
  if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node) || ts.isBinaryExpression(node)) {
    for (const w of wordings(node)) if (letters(w) >= MIN_LETTERS) found.set(JSON.stringify(w), w);
  }
  ts.forEachChild(node, visit);
}
for (const f of readdirSync(join(ROOT, "src"), { recursive: true }).sort()) {
  if (f.endsWith(".ts")) visit(ts.createSourceFile(f, readFileSync(join(ROOT, "src", f), "utf8"), ts.ScriptTarget.Latest, true));
}
writeFileSync(join(ROOT, "dist/activity/wording.json"), `${JSON.stringify([...found.values()].sort((a, b) => letters(b) - letters(a)))}\n`);
