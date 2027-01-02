// What a `.env`-style file gives a program is known whole, or the file is refused. Every value here is made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { parseEnv } from "node:util";
import { envFileValues } from "../dist/activity/env-file.js";
import { SecretRemover } from "../dist/activity/secrets.js";

const FILES = [".env", ".env.local", ".envrc", ".dev.vars", ".npmrc"], QUOTES = ["", '"', "'", "`"];
const plain = (s) => s.replace(/[^a-z0-9]/gi, "").toLowerCase();
/** Ways `v` may be printed: whole and encoded, and each 12 letters of it at an end of a run. */
const shownAs = (v) => [v, JSON.stringify(v).slice(1, -1), encodeURIComponent(v), Buffer.from(v).toString("hex"), Buffer.from(v).toString("base64"), ...(v.match(/[A-Za-z0-9]{12,}/g) ?? []).flatMap((w) => [w.slice(0, 12), w.slice(-12)])];
/** What of `v` can still be read once the file's values are removed. None when the file is refused. */
function readable(file, content, v) {
  let values;
  try { values = envFileValues(file, content); } catch { return []; }
  const remover = new SecretRemover(values);
  return shownAs(v).filter((s) => plain(remover.check(`printed ${s} here`).text ?? "").includes(plain(s)));
}
const refused = (file, content) => assert.throws(() => envFileValues(file, content), /plain one-line/, `${file}: ${JSON.stringify(content)}`);

test("a plain line's value is known, whichever program reads the file", () => {
  const LINES = {
    bare: (v) => `KEY=${v}`, double: (v) => `KEY="${v}"`, exported: (v) => `export KEY=${v}\n`, indented: (v) => `  KEY=${v}  \n`, spaced: (v) => `KEY = ${v}\n`, "before a comment": (v) => `# it's a comment\n\nKEY=${v} # the key's\n`,
    "after others": (v) => `A=1\nB="two"\nKEY=${v}\nC=3\n`, "after a byte order mark": (v) => `\ufeffKEY=${v}\n`, "turned off": (v) => `A=1\n# KEY=${v}\n`, "turned off, quoted": (v) => `#export KEY="${v}" # old\n`,
  };
  const SOME = { single: (v) => `KEY='${v}'`, backticks: (v) => `KEY=\`${v}\``, "quoted, before a comment": (v) => `KEY="${v}" # the key\n`, "ended by a mark": (v) => `KEY=${v}#more\nB=${v};more\n`, "in a query": (v) => `KEY=https://example.test/?a=1&key=${v}&b=2\n` };
  const NOT_PLAIN = { ".envrc": ["spaced", "backticks", "ended by a mark", "in a query"], ".npmrc": ["single", "backticks", "quoted, before a comment"] };
  const out = [];
  for (const file of FILES) for (const v of ["Zq7X", "Zq7XkV9w", "Zq7XkV9wPj3RtM5y"]) for (const [form, line] of Object.entries({ ...LINES, ...SOME })) {
    if (NOT_PLAIN[file]?.includes(form)) { refused(file, line(v)); continue; }
    assert.ok(envFileValues(file, line(v)).includes(v), `${file} / ${form}`);
    for (const s of readable(file, line(v), v)) out.push(`${file} / ${form}: ${s}`);
  }
  assert.deepEqual(out, []);
});

test("a line its readers may take differently refuses the file", () => {
  const A = "mK4zQw8LrT2v", B = "Xb7NcJ5yHs9d";
  const BETWEEN = ["\n", "\r", "\r\n", "\n\n", "\nNAME=x\n", "\\n", "\\r", "\\t", "\\", "\\\\", "\\\\n", "\\\"", "\\'", "\\\n", "\"", "'", "`", "$", "$OTHER", "${OTHER}", "$(cat key)", "\u00a0", "\u2028", "\f", "\0", "\ufffd"];
  for (const file of FILES) {
    for (const q of QUOTES) for (const x of BETWEEN) refused(file, `KEY=${q}${A}${x}${B}${q}\n`);
    for (const q of ['"', "'", "`"]) for (const v of [`${q}${A}`, `${q}\n${A}${q}`, `${q}${A}${q}${B}`, `${q}${A}${q} ${B}`, `${q}${A}${q}#${B}`, `${q}${A}${q} # ${q}${B}${q}`, `${A}${q}`, `${q}${A}\\${q}`]) refused(file, `KEY=${v}\n`);
    for (const content of [`KEY=${A}\r\n`, `KEY=${A} B=${B}\n`, `KEY=${A};B=${B}\n`, `KEY=\${OTHER:-${A}}\n`, `{"KEY":"${A}"}`, `KEY: ${A}\n`, `${A}\n`, `"KEY"=${A}\n`]) refused(file, content);
  }
  for (const content of [`if true; then\nexport KEY=${A}\nfi`, `export KEY=${A}; echo`, "dotenv"]) refused(".envrc", content);
  for (const content of ["[section]", `KEY="${A}#${B}"`]) refused(".npmrc", content);
});

test("a value that looks like a variable's name is known as it stands, or the file is refused", () => {
  const out = [], known = new Set();
  for (const file of FILES) for (const v of ["$zqkdwmxhrvtjbnfp", "${zqkdwmxhrvtjbnfp}", "$_zqkdwmxhrvtjbnfp", "$1zqkdwmxhrvtjbnfp", "${1zqkdwmxhrvtjbnfp}"])
    for (const q of QUOTES) for (const [before, after] of [["KEY=", ""], ["export KEY=", ""], ["  KEY = ", " "], ["KEY=\t", "\t"], ["KEY=", " # note"]]) {
      const line = `${before}${q}${v}${q}${after}\n`;
      try { envFileValues(file, line); known.add(file); } catch { continue; }
      for (const s of readable(file, line, v)) out.push(`${file}: ${JSON.stringify(line)}: ${s}`);
    }
  assert.deepEqual(out, []);
  assert.equal(known.size, FILES.length, "a plain name in no quotes is refused in none of them");
  assert.deepEqual(envFileValues(".npmrc", "; a comment\n# another\nsave-exact=true\n//registry.example/:_authToken=${TOKEN}\n").filter((v) => v), ["true", "true", "true", "${TOKEN}", "${TOKEN}", "${TOKEN}"]);
});

test("whatever Node itself reads from a file is known, or the file is refused", () => {
  const PARTS = ["", "\n", "\r", "\r\n", "\\n", "\\r", "\\\\n", "\\", "\\\"", "\\\n", '"', "'", "`", "$", "#", " #", " ", ";", "&", "=", "\t", "\u00a0", " B=", "("];
  const out = [];
  let known = 0;
  for (const open of QUOTES) for (const close of QUOTES) for (const x of PARTS) for (const y of PARTS) for (const inside of [`zqkd${x}wmxh${y}rvtj`, `${x}zqkdwmxhrvtj${y}`]) {
    const content = `KEY=${open}${inside}${close}\n`;
    try { envFileValues(".env", content); known++; } catch { continue; }
    for (const v of Object.values(parseEnv(content))) if (v) for (const s of readable(".env", content, v)) out.push([content, s]);
  }
  assert.ok(known > 600, `${known} read`);
  assert.deepEqual(out, []);
});

test("a command in a shell file refuses the file, and an assignment does not", () => {
  const WORDS = ["zqkdwmxhrvtj", "'zqkdwmxhrvtj'", '"zqkdwmxhrvtj"', "$zqkdwmxhrvtj", "${zqkdwmxhrvtj}", "'$zqkdwmxhrvtj'"];
  for (const start of ["", "  ", "export ", "export\t", "\texport  "]) for (const word of WORDS) {
    for (const space of [" ", "\t", " \t "]) for (const line of [`KEY${space}=${word}`, `KEY=${space}${word}`, `KEY${space}=${space}${word}`, `source${space}=${word}`, `.${space}=${word}`]) refused(".envrc", `A=1\n${start}${line}\n`);
    for (const name of ["1KEY", "1", "MY.KEY", "MY-KEY", ".", "-", "-KEY"]) refused(".envrc", `${start}${name}=${word}\n`);
    for (const end of ["", " ", "\t"]) assert.ok(envFileValues(".envrc", `${start}KEY=${word}${end}\n`).includes(word.replace(/['"]/g, "")), `${start}KEY=${word}${end}`);
  }
  assert.deepEqual(readable(".envrc", "KEY='$abcdefghijklmnop'\n", "$abcdefghijklmnop"), []);
});

test("bash runs no command from a shell file that is read, and every value it gets is known", () => {
  const INSIDE = ["", "zqkdwmxhrvtj", "$zqkdwmxhrvtj", "zqkd wmxh", "zqkd#wmxh", "zqkd;wmxh", "zqkd=wmxh", "~", "{a,b}", "*"], wrong = [];
  let known = 0;
  for (const start of ["", " ", "export ", "export\t"]) for (const name of ["KEY", "KEY ", "1KEY", "K.EY", "source ", ". "]) for (const space of ["", " ", "\t"]) for (const q of QUOTES) for (const inside of INSIDE) for (const end of ["", " ", " # note", "#note", " B=2"]) {
    const content = `${start}${name}=${space}${q}${inside}${q}${end}\n`;
    let values;
    try { values = envFileValues(".envrc", content); known++; } catch { continue; }
    // Restricted, with no program to find: a command let through by mistake can only fail.
    const ran = spawnSync("/bin/bash", ["--norc", "-r", "-c", `${content}[ $? = 0 ] && printf %s "$KEY"`], { encoding: "utf8", env: { PATH: "/nonexistent" } });
    if (ran.error || ran.status !== 0 || ran.stderr || (ran.stdout && !values.includes(ran.stdout))) wrong.push([content, ran.stdout, ran.stderr]);
  }
  assert.ok(known > 150, `${known} read`);
  assert.deepEqual(wrong, []);
});
