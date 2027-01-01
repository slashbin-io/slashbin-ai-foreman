import { redactText } from "../redact.js";
import { MAX_TEXT, type TextFields } from "./line.js";

/**
 * Decides whether a piece of session output may leave the machine (docs/activity.md). Values the Foreman knows are
 * removed, plain and encoded; anything that still looks like a secret, known or not, withholds the whole text.
 */

/** The longest output examined. A longer one is withheld whole: cutting first could leave half a secret nobody recognises. */
const MAX_RAW = 64 * 1024;
/** An unbroken run longer than this is withheld unread. It also bounds the time the patterns below can take. */
const MAX_RUN = 1024;
/** The shortest whole value removed, in visible characters, and the shortest part of one. Shorter ones match ordinary text. */
const MIN_VALUE = 4, MIN_PART = 8;
/** The most punctuation and spaces looked over between two characters of a value that is nearly all punctuation. */
const MAX_GAP = 16;
/** Terminal codes nested deeper than this withhold the text. */
const MAX_NESTED = 4;
/** So many letters and digits in a row of a secret, or of an encoded form of it, withhold the text. */
const PIECE = 12;
/** One fewer for base64: where a piece starts or ends, a character can belong half to what stood beside it. */
const BASE64_PIECE = PIECE - 1;
const REMOVED = "[***]";

/** Half a surrogate pair becomes the replacement character. */
const wellFormed = (s: string): string => s.replace(/[\ud800-\udfff]/gu, "\ufffd");
const bytesOf = (v: string, enc: "base64" | "base64url" | "hex"): string => Buffer.from(v).toString(enc);

/** A value, and the parts of it that are secrets on their own: the token in `Bearer …`, each line of a key, a URL's password. */
function partsOf(value: string): string[] {
  const whole = value.trim();
  const passwords = [...whole.matchAll(/:\/\/[^\s:/@]*:([^\s@/]+)@/g)].flatMap((m) => { try { return [m[1]!, decodeURIComponent(m[1]!)]; } catch { return [m[1]!]; } });
  // `${NAME:-value}` in a settings file holds a value of its own.
  const defaults = [...whole.matchAll(/\$\{\w+:-([^}]*)\}/g)].map((m) => m[1]!);
  return [value, whole, ...passwords, ...defaults].filter((v) => v.length >= MIN_VALUE).concat(whole.split(/[\s=,;&?:@]+/).filter((v) => v.length >= MIN_PART));
}

/** The base64 of `v` wherever it starts in a longer encoded text: three alignments, without the characters its neighbours share. */
const base64Forms = (v: string): string[] => [0, 1, 2].flatMap((pad) => {
  const from = [0, 2, 3][pad]!, to = Math.floor(((pad + Buffer.byteLength(v)) * 8) / 6);
  return (["base64", "base64url"] as const).map((e) => bytesOf("\0".repeat(pad) + v, e).slice(from, to));
});

const unicode = (s: string, which: RegExp): string => s.replace(which, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
/**
 * Hex, percent-encoded and JSON-escaped, in small letters where a form has a choice. Encoders differ in which characters
 * they escape, so each usual set is its own form.
 */
function escapedForms(v: string): string[] {
  const percent = encodeURIComponent(wellFormed(v)), json = JSON.stringify(v).slice(1, -1), ascii = /[^\x20-\x7e]/g;
  const marks = (which: RegExp): string => percent.replace(which, (c) => `%${bytesOf(c, "hex")}`);
  const small = (s: string): string => s.replace(/%../g, (x) => x.toLowerCase());
  return [
    bytesOf(v, "hex"),
    ...[encodeURI(wellFormed(v)), percent, percent.replace(/%20/g, "+"), marks(/[!'()~]/g).replace(/%20/g, "+"), marks(/[!'()*]/g), marks(/[!'()*~_.-]/g)].map(small),
    json, unicode(json, ascii), unicode(json, /[^\x20-\x7e]|[<>&'+]/g), unicode(v.replace(/["\\]/g, "\\$&"), ascii), unicode(v, /[^A-Za-z0-9]/g), unicode(v, /[^]/g),
  ];
}
/** Letters and digits only, so spaces, line breaks, colons or quotes put between a secret's characters do not hide it. */
const squash = (s: string): string => s.replace(/[^\p{L}\p{N}]+/gu, "");
/**
 * All but base64 is compared without regard to case, which hex and escapes do not fix. Each character is folded by itself
 * to one of the same length, so nothing beside a secret can change how it is read.
 */
const fold = (s: string): string => s.replace(/[A-Z]+/g, (x) => x.toLowerCase()).replace(/[^\P{Lu}A-Z]|\u03c2/gu, (c) => (c === "\u03c2" ? "\u03c3" : c.toLowerCase().slice(0, c.length)));
/** All letters or all digits: short, it can be part of an ordinary word or number. */
const ORDINARY = /^(?:\p{L}+|\p{N}+)$/u;

/** Shapes redact.ts does not list. One that matches withholds the text. */
const SHAPES: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*(?:PRIVATE KEY|CERTIFICATE)/,
  /\b(?:dp\.(?:pt|st|ct|sa|scim|audit)\.|npm_|rnd_|glpat-|glsa_|glc_|hf_|ph[cx]_|lin_api_|ntn_|shp(?:at|ca|pa|ss)_|whsec_|(?:sk|rk|pk)_(?:live|test)_|SG\.|AIza|ya29\.|pypi-|dop_v1_|AGE-SECRET-KEY-)[A-Za-z0-9_-]{8,}/,
  // A dump: an address, then columns of bytes or characters.
  /^[ \t]*[0-9a-f]{6,8}:?(?:[ \t]+\S{1,4}){6,}/im,
];
const GIT_HASH = /^[0-9a-f]{40}$/i;
const looksSecret = (run: string): boolean =>
  !GIT_HASH.test(run) && ((run.length >= 32 && /^[0-9a-f]+$/i.test(run)) || (/[a-z]/.test(run) && /[A-Z]/.test(run) && /\d/.test(run)) || (/^[A-Za-z0-9]+$/.test(run) && (run.match(/\d/g)?.length ?? 0) >= 3));

function hasSecretShape(text: string): boolean {
  if (redactText(text, []) !== text || SHAPES.some((re) => re.test(text))) return true;
  // A token is judged whole, and again between its dashes and underscores.
  return [/[A-Za-z0-9+_-]{20,}/g, /[A-Za-z0-9]{20,}/g].some((re) => (text.match(re) ?? []).some(looksSecret));
}

/** No invisible characters, nor control characters but those that terminal codes are made of. */
const visible = (s: string): string => wellFormed(s.replace(/[^\P{Cc}\n\t\x07\x1b\x90\x98\x9b-\x9f]|\p{Cf}|\p{Default_Ignorable_Code_Point}/gu, ""));
const noControls = (s: string): string => s.replace(/[^\P{Cc}\n\t]/gu, "");
const TERMINAL_CODES = /(?:\x1b[\]PX^_]|[\x90\x98\x9d-\x9f])[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)?|(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|\x1b[ -/]*[0-~]/g;
/** Plain text: no colours, links, control or invisible characters, any of which could split a secret in two. `nested`: some codes are left. */
function plain(s: string): { text: string; nested: boolean } {
  let text = visible(s), nested = true;
  // Taking one code out can put another together.
  for (let i = 0; i < MAX_NESTED && nested; i++) { const before = text; text = text.replace(TERMINAL_CODES, ""); nested = text !== before; }
  return { text: noControls(text), nested };
}

/** A text as it is, without its invisible characters, and plain: what is left of a value or a form of it wherever it is printed. */
const states = (s: string): string[] => [s, noControls(visible(s)), plain(s).text];

/** The text in order, with each run of known characters as one REMOVED. */
function* runs(text: string, known: Uint8Array): Generator<string> {
  for (let i = 0, j = 0; i < text.length; i = j) {
    while (j < text.length && known[j] === known[i]) j++;
    yield known[i] ? REMOVED : text.slice(i, j);
  }
}

export class SecretRemover {
  /** Every value and form removed on sight: folded, and base64 as it is. */
  private readonly forms = new Set<string>();
  private readonly base64Forms = new Set<string>();
  /** Every stretch of PIECE letters and digits of a secret and of each of its forms, folded. Cut after encoding, so a cut inside an escape is here too. */
  private readonly pieces = new Set<string>();
  private readonly base64Pieces = new Set<string>();
  /** The letters and digits of values and forms with fewer than PIECE. */
  private readonly short = new Set<string>();
  private readonly base64Short = new Set<string>();
  /** Values and forms with hardly a letter or digit, punctuation and all. */
  private readonly sparse = new Set<string>();
  /** Values with characters that `plain` takes out, as they are. */
  private readonly unplain: readonly string[];

  constructor(values: Iterable<string>) {
    const all = [...values];
    this.unplain = all.map((v) => v.trim()).filter((v) => v.length >= MIN_VALUE && plain(v).text !== v);
    // Text is compared once characters are taken out of it, so a value and its forms are known with those and without.
    // Outside English, capitals can be other letters than folding gives: ß is SS.
    const cased = all.flatMap((v) => [v.toUpperCase(), v.toLowerCase()].filter((c) => fold(c) !== fold(v)));
    for (const v of new Set([...all, ...cased].flatMap(states).flatMap(partsOf))) {
      for (const f of new Set([v, ...escapedForms(v)].flatMap(states).map(fold))) this.add(f, this.forms, this.pieces, this.short, PIECE);
      for (const f of [...base64Forms(v), bytesOf(v, "base64").replace(/=+$/, "")]) this.add(f, this.base64Forms, this.base64Pieces, this.base64Short, BASE64_PIECE);
    }
  }

  private add(form: string, forms: Set<string>, pieces: Set<string>, short: Set<string>, size: number): void {
    if (form.length >= MIN_VALUE) forms.add(form);
    const s = squash(form);
    if (s.length < MIN_VALUE) { if (form.length >= MIN_VALUE) this.sparse.add(fold(form)); return; }
    if (s.length < size) { short.add(s); return; }
    const folded = fold(s);
    for (let i = 0; i + size <= folded.length; i++) pieces.add(folded.slice(i, i + size));
  }

  /** Which characters of the text belong to a known value or one of its forms. */
  private known(text: string): Uint8Array {
    const edge = new Int32Array(text.length + 1), known = new Uint8Array(text.length);
    for (const [forms, t] of [[this.forms, fold(text)], [this.base64Forms, text]] as const)
      for (const f of forms) for (let i = t.indexOf(f); i >= 0; i = t.indexOf(f, i + 1)) { edge[i]! += 1; edge[i + f.length]! -= 1; }
    for (let i = 0, open = 0; i < text.length; i++) known[i] = (open += edge[i]!) > 0 ? 1 : 0;
    return known;
  }

  /** Whether any piece of a secret is in the text, whatever stands between its letters and digits, and is not all in what is removed. */
  private hasPiece(text: string, removed?: Uint8Array): boolean {
    // `gone[i]`: how many of the first i letters and digits are removed.
    const gone = [0], edges = new Set([0]);
    let s = "";
    for (const m of text.matchAll(/[\p{L}\p{N}]+/gu)) {
      for (let i = m.index; i < m.index + m[0].length; i++) gone.push(gone.at(-1)! + (removed?.[i] ?? 0));
      s += m[0];
      edges.add(s.length);
    }
    const left = (i: number, n: number) => gone[i + n]! - gone[i]! < n, folded = fold(s);
    for (const [pieces, size] of [[this.pieces, PIECE], [this.base64Pieces, BASE64_PIECE]] as const)
      for (let i = 0; i + size <= s.length; i++) if (pieces.has(folded.slice(i, i + size)) && left(i, size)) return true;
    for (const [short, t] of [[this.short, folded], [this.base64Short, s]] as const)
      for (const p of short) {
        // One too short to be told from part of an ordinary word counts only as a whole word.
        const asWord = short === this.short && p.length < MIN_PART && ORDINARY.test(p);
        for (let i = t.indexOf(p); i >= 0; i = t.indexOf(p, i + 1)) if ((!asWord || (edges.has(i) && edges.has(i + p.length))) && left(i, p.length)) return true;
      }
    return this.sparse.size > 0 && this.hasSparse(fold(text), removed);
  }

  /** Whether a value that is nearly all punctuation is in the text, its characters in order with only other punctuation between. */
  private hasSparse(text: string, removed?: Uint8Array): boolean {
    for (const p of this.sparse) for (let i = text.indexOf(p[0]!); i >= 0; i = text.indexOf(p[0]!, i + 1)) {
      let at = i, n = 0, all = true;
      for (let gap = 0; at < text.length && n < p.length && gap <= MAX_GAP; at++) {
        if (text[at] === p[n]) { n++; gap = 0; all &&= removed?.[at] === 1; } else if (/[\p{L}\p{N}]/u.test(text[at]!)) break; else gap++;
      }
      if (n === p.length && !all) return true;
    }
    return false;
  }

  /** The text that may be sent, or why none may. */
  check(raw: string): TextFields {
    const secret: TextFields = { withheld: "secret-shape" };
    if (raw.length > MAX_RAW) return { withheld: "too-large" };
    const { text: whole, nested } = plain(raw);
    if (nested || new RegExp(`[\\w+./=-]{${MAX_RUN + 1}}`).test(whole)) return secret;
    // A terminal code can take a secret's first letters with it, so the text is looked at with its codes too.
    const coded = noControls(visible(raw));
    if (this.unplain.some((v) => raw.includes(v)) || (coded !== whole && this.hasPiece(coded))) return secret;
    // Asked before the removal too: taking out one part of a secret can leave the rest of it too short to know.
    const known = this.known(whole);
    if (this.hasPiece(whole, known)) return secret;
    const text = [...runs(whole, known)].join("");
    // Nor may taking out a word that a known value happens to be, such as `password`, hide what stands beside it.
    if (this.hasPiece(text) || [coded, whole, text].some(hasSecretShape)) return secret;
    const cut = text.length - MAX_TEXT;
    return cut > 0 ? { text: wellFormed(text.slice(cut)), cut } : { text };
  }
}
