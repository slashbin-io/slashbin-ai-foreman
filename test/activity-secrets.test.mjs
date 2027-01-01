// What SecretRemover may never let out: a known secret or a piece of one, in any form, whatever stands beside it. Every value
// here is made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import { SecretRemover } from "../dist/activity/secrets.js";

const LOWER = "abcdefghijklmnopqrstuvwxyz";
const VALUES = {
  "small letters": LOWER, "capitals": LOWER.toUpperCase(), digits: "31415926535897932384626433",
  mixed: ["Zq7wKnown", "Value91xKcd44mPq"].join(""), punctuated: "pq/rs+tu~vw?xy>ab%cd\"ef\\gh&ij<kl", short: ["hunter", "2hunt"].join(""),
};
const count = (s) => (s.match(/[A-Za-z0-9]/g) ?? []).length;
/** The first `n` letters and digits from place `i` on, with what stands between them. */
const piece = (v, i, n) => { let e = i; while (e < v.length && count(v.slice(i, e)) < n) e++; return v.slice(i, e); };
const PARTS = {
  whole: (v) => v, "first 12": (v) => piece(v, 0, 12), "12 inside": (v) => piece(v, 5, 12), "13 inside": (v) => piece(v, 3, 13), "first 18": (v) => piece(v, 0, 18),
  "last 12": (v) => { let i = v.length; while (i && count(v.slice(i)) < 12) i--; return v.slice(i); },
};
const b64 = (enc, pad) => (v) => Buffer.from("~".repeat(pad) + v + "~".repeat(pad)).toString(enc);
const hex = (v) => Buffer.from(v).toString("hex");
const FORMS = {
  plain: (v) => v, hex, "HEX": (v) => hex(v).toUpperCase(),
  ...Object.fromEntries(["base64", "base64url"].flatMap((e) => [0, 1, 2].map((p) => [`${e} at ${p}`, b64(e, p)]))),
  percent: encodeURIComponent, "percent, small": (v) => encodeURIComponent(v).replace(/%../g, (x) => x.toLowerCase()), JSON: (v) => JSON.stringify(v).slice(1, -1),
};
const between = (sep) => (s) => [...s].join(sep);
const SPLITS = {
  "in one piece": (s) => s, spaces: between(" "), tabs: between("\t"), lines: between("\n"), "Windows lines": between("\r\n"), dashes: between("-"), "a dot and a space": between(". "),
  quotes: between('"'), "quoted list": between("', '"), controls: between("\x01"), colours: between("\x1b[31m"), invisible: between("\u200b"), "invisible and a space": between("\u200b \u2060"), "every seventh": (s) => s.replace(/(.{7})/g, "$1\n  "),
};

test("no known secret, and no 12 letters and digits of one, gets out: every kind, part, encoding and way of splitting it", () => {
  let cases = 0;
  const out = [];
  for (const [kind, value] of Object.entries(VALUES)) {
    const remover = new SecretRemover([value]);
    for (const [part, cut] of Object.entries(PARTS)) if (count(cut(value)) >= Math.min(12, count(value))) for (const [form, encode] of Object.entries(FORMS)) for (const [split, apart] of Object.entries(SPLITS)) {
      const shown = apart(encode(cut(value))), r = remover.check(`before: ${shown} :after`);
      cases++;
      // Withheld: nothing is sent. Removed: what is left is at most the few characters an encoding shares with its neighbours.
      if (r.text !== undefined && !(r.text.includes("[***]") && count(r.text) <= count("beforeafter") + 6)) out.push(`${kind} / ${part} / ${form} / ${split}: ${JSON.stringify(r.text)}`);
    }
  }
  assert.ok(cases > 5_000, `${cases} cases`);
  assert.deepEqual(out.slice(0, 20), [], `${out.length} of ${cases} got out`);
});

// Each of these is cut AFTER it is encoded, so a cut can fall inside an escape, a byte or a base64 group.
const unicode = (s, which) => s.replace(which, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
const inCapitals = (s) => s.replace(/%..|(?<=\\u)[0-9a-f]{4}/g, (x) => x.toUpperCase());
const json = (v) => JSON.stringify(v).slice(1, -1);
const strict = (v) => encodeURIComponent(v).replace(/[!'()*~_.-]/g, (c) => `%${hex(c)}`);
const ESCAPES = {
  "every control by number": (v) => unicode(v.replace(/["\\]/g, "\\$&"), /[^\x20-\x7e]/g), "for a web page": (v) => unicode(json(v), /[<>&'+]|[^\x20-\x7e]/g), "every mark by number": (v) => unicode(v, /[^A-Za-z0-9]/g),
};
const ENCODED = {
  plain: (v) => v, hex, HEX: FORMS.HEX, percent: encodeURIComponent, "percent, small": FORMS["percent, small"], "percent, a whole address": encodeURI,
  "percent, strict": (v) => encodeURIComponent(v).replace(/[!'()*]/g, (c) => `%${hex(c)}`), "percent, every mark": (v) => inCapitals(strict(v)), "percent, every mark, small": (v) => strict(v).replace(/%../g, (x) => x.toLowerCase()), "a form field": (v) => new URLSearchParams({ a: v }).toString().slice(2), JSON: json,
  ...Object.fromEntries(Object.entries(ESCAPES).flatMap(([n, f]) => [[`JSON, ${n}`, f], [`JSON, ${n}, capitals`, (v) => inCapitals(f(v))]])),
};
// Base64 from the first character that carries any of the value to the last, in each alignment.
for (const e of ["base64", "base64url"]) for (const pad of [0, 1, 2]) ENCODED[`${e} at ${pad}`] = (v) => b64(e, pad)(v).slice(Math.floor((pad * 8) / 6), Math.ceil(((pad + Buffer.byteLength(v)) * 8) / 6));
const { short: _, ...LONG } = VALUES;
const CUT_VALUES = {
  ...LONG, grouped: "aabbccdd-eeff-gggg-hhhh-iiiiiiiiiiii", "three lines": "Zq7w\nKnownValue91\r\nxKcd\t44mPq", controls: "ab\x01cd\x7fef\"gh\\ij'kl<mn>op&qr st+uv", accents: "pässwörd-größer-ñandú-42",
};

test("no 12 letters and digits cut from an encoded secret get out, wherever the cut falls", () => {
  let cases = 0;
  const out = [];
  for (const [kind, value] of Object.entries(CUT_VALUES)) {
    const remover = new SecretRemover([value]);
    for (const [form, encode] of Object.entries(ENCODED)) {
      const whole = encode(value), cuts = new Set();
      for (const n of [12, 13, 19]) for (let i = 0; i < whole.length; i++) { const c = piece(whole, i, n); if (count(c) === n) cuts.add(c); }
      [...cuts].forEach((c, i) => {
        // Every cut in one piece and spaced out; every other way of splitting on the first, the last and some between.
        const splits = i % 11 === 0 || i === cuts.size - 1 ? Object.entries(SPLITS) : ["in one piece", "spaces"].map((s) => [s, SPLITS[s]]);
        for (const [split, apart] of splits) {
          const r = remover.check(`before: ${apart(c)} :after`);
          cases++;
          if (r.text !== undefined && !(r.text.includes("[***]") && count(r.text) <= count("beforeafter") + 6)) out.push(`${kind} / ${form} / ${split}: ${JSON.stringify(r.text)}`);
        }
      });
    }
  }
  assert.ok(cases > 20_000, `${cases} cases`);
  assert.deepEqual(out.slice(0, 20), [], `${out.length} of ${cases} got out`);
});

test("no terminal code or invisible letter between a secret's characters hides it", () => {
  const r = new SecretRemover([LOWER]);
  for (const code of ["\x1b(B", "\x1b[0m", "\x9b31m", "\x1bc", "\x1b]8;;http://x\x07", "\x1bPq\x1b\\", "\u3164", "\u034f", "\u2060"])
    for (const s of [LOWER, LOWER.slice(3, 15)]) assert.ok(!/[d-o]{3}/.test((r.check([...s].join(code)).text ?? "").replace(/[^a-z]/g, "")), JSON.stringify(code));
});

test("a value too short for pieces is still caught whole, as it is and split, and ordinary words are not taken for one", () => {
  const r = new SecretRemover(["hunter2", "k9Tx"]);
  assert.deepEqual(r.check("the hunter2 key"), { text: "the [***] key" });
  for (const s of ["h u n t e r 2", "hun-ter2", "k 9 T x", Buffer.from("hunter2").toString("base64"), Buffer.from("k9Tx").toString("base64"), hex("k9Tx").replace(/(..)/g, "$1 ")])
    assert.ok(!JSON.stringify(r.check(`x ${s} y`)).includes(s), s);
  for (const s of ["twelve hunters, 2 dogs", "12 tests passed in 3 files"]) assert.deepEqual(r.check(s), { text: s });
});

/** Whether a text that holds `shown` between two words may be sent with it: nothing was withheld, and nothing removed but a few shared characters. */
const gotOut = (remover, shown, words = ["before: ", " :after"]) => {
  const { text } = remover.check(words.join(shown));
  return text !== undefined && !(text.includes("[***]") && count(text) <= count(words.join("")) + 6);
};
const mixedCase = (s) => [...s].map((c, i) => (i % 2 ? c.toUpperCase() : c.toLowerCase())).join("");

test("a whole short secret does not get out in any form, in capitals or not, glued to other text or split anywhere, inside an escape too", () => {
  let cases = 0;
  const out = [];
  for (const value of ["k9Tx", "a?bc", "ab-c", "a?b!", "?!*&", "Wm4!", "abcd", "1234", "é?ñ1", "pq/rs", "a\"b\\c", "a\nbc", "hunter2", "a b'c<d", "qwertyuiop"]) {
    const remover = new SecretRemover([value]);
    for (const [form, encode] of Object.entries(ENCODED)) {
      // The case of base64 is part of the value.
      for (const spell of form.startsWith("base64") ? [(s) => s] : [(s) => s, (s) => s.toLowerCase(), (s) => s.toUpperCase(), mixedCase]) {
        const shown = spell(encode(value));
        for (const [split, apart] of Object.entries(SPLITS)) { cases++; if (gotOut(remover, apart(shown))) out.push(`${JSON.stringify(value)} / ${form} / ${split}: ${shown}`); }
        cases++;
        if (gotOut(remover, shown, ["before", "after"])) out.push(`${JSON.stringify(value)} / ${form} / glued: ${shown}`);
      }
    }
  }
  assert.ok(cases > 10_000, `${cases} cases`);
  assert.deepEqual(out.slice(0, 20), [], `${out.length} of ${cases} got out`);
});

const chars = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => String.fromCharCode(from + i));
// Every byte a terminal code may have in each place, and every kind of character that is taken out.
const TAKEN_OUT = [
  ...chars(0x30, 0x7e).filter((c) => !"[]PX^_".includes(c)).flatMap((end) => [`\x1b${end}`, `\x1b(${end}`]), ...chars(0x20, 0x2f).map((c) => `\x1b${c}B`), "\x1b $B",
  ...["\x1b[", "\x9b"].flatMap((csi) => [...chars(0x40, 0x7e).map((end) => `${csi}31${end}`), ...chars(0x30, 0x3f).map((c) => `${csi}${c}m`), ...chars(0x20, 0x2f).map((c) => `${csi}1${c}q`), `${csi}m`]),
  "\x1b]8;;http://x\x07", "\x1b]0;title\x1b\\", "\x9d0;title\x9c", "\x1bPq\x1b\\", "\x00", "\x01", "\x08", "\x7f", "\x85", "\u200b", "\u2060", "\ufeff", "\u00ad", "\u034f", "\u3164", "\u115f", "\uffa0", "\ufe0f", "\u{e0041}",
  "\x1b\x1b[31m[31m", "\x1b\u200b[31m", "\x1b[3\x011m",
];

test("a secret that holds characters taken out of the text is known with them and without, and so is any text that holds them", () => {
  let cases = 0;
  const out = [];
  for (const code of TAKEN_OUT) for (const [times, mark] of [["once", code], ["twice", code + code]]) {
    for (const [place, value] of Object.entries({ "at the start": `${mark}abcdefghijkl`, inside: `abcdef${mark}ghijkl`, "at the end": `abcdefghijkl${mark}`, everywhere: `${mark}abcd${mark}efgh${mark}ijkl${mark}`, "in a longer one": `abcdefghij${mark}klmnopqrstuv`, "in a short one": `k9${mark}Tx` })) {
      const letters = value.startsWith("k9") ? "k9Tx" : place === "in a longer one" ? LOWER.slice(0, 22) : LOWER.slice(0, 12);
      const known = new SecretRemover([value]), plainly = new SecretRemover([letters]);
      for (const [remover, shown] of [
        [known, value], [known, letters], [known, [...letters].join(" ")], [known, hex(letters)], [known, hex(value)], [known, encodeURIComponent(value)], [known, json(value)], [known, Buffer.from(value).toString("base64")],
        [plainly, value], ...(place === "in a longer one" ? [[known, value.slice(4)], [known, letters.slice(4, 16)], [plainly, value.slice(4)]] : []),
      ]) { cases++; if (gotOut(remover, shown)) out.push(`${JSON.stringify(code)} ${times} ${place}: ${JSON.stringify(shown)}`); }
    }
    // A code left open just before a secret takes its first letters with it.
    for (const open of ["\x1b", "\x1b(", "\x1b[", "\x9b", "\x1b[31"]) { cases++; if (gotOut(new SecretRemover([LOWER.slice(0, 12)]), LOWER.slice(0, 12), [`before ${open}`, " :after"])) out.push(`after ${JSON.stringify(open)}`); }
  }
  assert.ok(cases > 10_000, `${cases} cases`);
  assert.deepEqual(out.slice(0, 20), [], `${out.length} of ${cases} got out`);
});

// Letters whose other case is longer, depends on the letters around them, or is two letters, and ones outside the 16-bit range.
const ODD_CASE = ["İ", "Σ", "ς", "σ", "ß", "ẞ", "ŉ", "ǅ", "ﬃ", "ΐ", "K", "Å", "Ω", "ı", "I\u0307", "\u0345", "\u{10400}", "\u{1e900}", "😀", "Z", "z"];
const SIDES = { before: (c, s) => c + s, after: (c, s) => s + c, "both sides": (c, s) => c + s + c, "both sides, in a word": (c, s) => `Q${c}${s}${c}Q`, separated: (c, s) => `${c} ${s} ${c}` };

test("nothing beside or inside a secret changes how it is read, whatever its letters do when their case is changed", () => {
  const out = [];
  let cases = 0;
  const tryAll = (value, words, parts) => {
    const r = new SecretRemover([value]);
    for (const c of ODD_CASE) for (const [side, put] of Object.entries(SIDES)) for (const [part, s] of Object.entries(parts))
      for (const [form, f] of Object.entries({ "as it is": (x) => x, capitals: (x) => x.toUpperCase(), "small letters": (x) => x.toLowerCase(), "hex in capitals": (x) => hex(x).toUpperCase(), percent: encodeURIComponent, "every character escaped": (x) => unicode(x, /[^]/g), spaced: (x) => [...x].join(" "), "on lines": (x) => [...x].join("\n") })) {
        // Under 8 letters and nothing else, split up, is only known as a word of its own: a limit by design.
        if (/^\p{L}{1,7}$/u.test(value) && /spaced|lines/.test(form) && side !== "separated") continue;
        cases++;
        const shown = put(c, f(s)), sent = JSON.stringify(r.check(`build ${shown} failed`).text ?? "");
        // What is beside the secret may go; the secret may not, in the form printed or in any case of it.
        const left = (x) => x.normalize("NFKC").toLowerCase().replace(/ς/g, "σ").replace(/\\n|[^\p{L}\p{N}]/gu, "");
        if (left(sent).includes(left(JSON.stringify(f(s))))) out.push(`${words} / ${part} / ${form} / ${JSON.stringify(c)} ${side}`);
      }
  };
  tryAll("ABCDEFGHIJKL", "capitals", { whole: "ABCDEFGHIJKL" });
  tryAll("ABCΣ", "ends in sigma", { whole: "ABCΣ" });
  tryAll("Zq7wKnownValue91xyPart", "mixed", { whole: "Zq7wKnownValue91xyPart", "a piece": "KnownValue91" });
  for (const c of ODD_CASE) tryAll(`Mn4p${c}KnownValue91${c}Xy`, `holds ${JSON.stringify(c)}`, { whole: `Mn4p${c}KnownValue91${c}Xy`, "a piece": `n4p${c}KnownValue91` });
  assert.ok(cases > 30_000, `${cases} cases`);
  assert.deepEqual(out.slice(0, 20), [], `${out.length} of ${cases} got out`);
});

test("no known value hides a secret nobody listed: what is withheld with nothing known is withheld whatever is known", () => {
  const words = "woodland-bridge-morning", run = ["Qm4", "Zt8", "Lw2", "Vx6", "Kd9", "Rb3", "Hn7", "Pc5"].join("");
  const SHAPED = {
    assignment: `password=${words}`, "in a longer name": `DB_PASSWORD: ${words}`, "in JSON": `{"apiKey": "${words}"}`, "client secret": `client_secret = '${words}'`, scheme: `Authorization: Bearer ${words}`, basic: `Basic ${words}`,
    address: `postgres://app:${words}@host/db`, "vendor, one": `ghp_${"a1b2".repeat(6)}`, "vendor, two": `sk-ant-${"a1b2".repeat(6)}`, "vendor, three": `xoxb-${"1234".repeat(4)}`, "vendor, four": `AKIA${"AB12".repeat(4)}`,
    "signed token": ["eyJ" + "hbGciOiJub25l", "eyJ" + "zdWIiOiJtYWRl", "c2lnbmF0dXJl"].join("."), "private key": `${"-".repeat(5)}BEGIN PRIVATE ${"KEY"}${"-".repeat(5)}\n${words}`, run, "hex run": "0a1b2c3d".repeat(6), "hex dump": `00000000: ${"7761 6c6b ".repeat(4)} walk`,
  };
  const secret = { withheld: "secret-shape" }, out = [];
  let cases = 0;
  for (const [kind, shaped] of Object.entries(SHAPED)) for (const shown of [shaped, `\x1b${shaped}`, `\x1b[31m${shaped}\x1b[0m`]) {
    const text = `before\n${shown} after`;
    assert.deepEqual(new SecretRemover([]).check(text), secret, `${kind}, nothing known: ${JSON.stringify(shown)}`);
    for (const n of [4, 5, 6, 8, 12]) for (let i = 0; i + n <= shaped.length; i++) { cases++; if (new SecretRemover([shaped.slice(i, i + n)]).check(text).text !== undefined) out.push(`${kind}: ${shaped.slice(i, i + n)}`); }
  }
  assert.ok(cases > 5_000, `${cases} cases`);
  assert.deepEqual(out.slice(0, 20), [], `${out.length} of ${cases} got out`);
});

test("coloured and ordinary output still goes, and codes nested without end do not", () => {
  const r = new SecretRemover(["k9Tx", "a?bc", "--ci", LOWER]);
  assert.deepEqual(r.check("\x1b[32m✔\x1b[0m 12 tests passed (3 files), run a b c"), { text: "✔ 12 tests passed (3 files), run a b c" });
  assert.deepEqual(r.check(`${"\x1b".repeat(30)}${"[1m".repeat(30)} x`), { withheld: "secret-shape" });
  const many = "?!".repeat(30_000), from = performance.now();
  new SecretRemover(["?!?!*", "!!!!"]).check(many);
  assert.ok(performance.now() - from < 2_000);
});
