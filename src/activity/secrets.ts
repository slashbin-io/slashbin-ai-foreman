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
/** The shortest whole value removed, and the shortest part or encoded form of one. Shorter ones match ordinary text. */
const MIN_VALUE = 4, MIN_FORM = 8;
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
  return [whole, ...passwords, ...defaults].filter((v) => v.length >= MIN_VALUE).concat(whole.split(/[\s=,;&?:@]+/).filter((v) => v.length >= MIN_FORM));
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
  const small = (s: string): string => s.replace(/%../g, (x) => x.toLowerCase());
  return [
    bytesOf(v, "hex"),
    ...[encodeURI(wellFormed(v)), percent, percent.replace(/%20/g, "+"), percent.replace(/[!'()*~_.-]/g, (c) => `%${bytesOf(c, "hex")}`)].map(small),
    json, unicode(json, ascii), unicode(json, /[^\x20-\x7e]|[<>&'+]/g), unicode(v.replace(/["\\]/g, "\\$&"), ascii), unicode(v, /[^A-Za-z0-9]/g),
  ];
}
/** The same forms with their escapes in capitals. */
const capitals = (f: string): string => (/^[0-9a-f]+$/.test(f) ? f.toUpperCase() : f.replace(/%..|(?<=\\u)[0-9a-f]{4}/g, (x) => x.toUpperCase()));

/** Letters and digits only, so spaces, line breaks, colons or quotes put between a secret's characters do not hide it. */
const squash = (s: string): string => s.replace(/[^\p{L}\p{N}]+/gu, "");
/** Pieces are compared without regard to case, which hex and escapes do not fix. The length stays the same. */
const fold = (s: string): string => s.replace(/[A-Z]+/g, (x) => x.toLowerCase());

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

/** Plain text: no colours, links, control or invisible characters, any of which could split a secret in two. */
const plain = (s: string): string => wellFormed(s
  .replace(/(?:\x1b[\]PX^_]|[\x90\x98\x9d-\x9f])[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)?/g, "").replace(/(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g, "").replace(/\x1b[ -/]*[0-~]/g, "")
  .replace(/\r\n/g, "\n").replace(/[^\P{Cc}\n\t]|\p{Cf}|\p{Default_Ignorable_Code_Point}/gu, ""));

/** The text in order, with each run of known characters as one REMOVED. */
function* runs(text: string, known: Uint8Array): Generator<string> {
  for (let i = 0, j = 0; i < text.length; i = j) {
    while (j < text.length && known[j] === known[i]) j++;
    yield known[i] ? REMOVED : text.slice(i, j);
  }
}

export class SecretRemover {
  /** Every form removed on sight. */
  private readonly forms: readonly string[];
  /** Every stretch of PIECE letters and digits of a secret and of each of its forms, folded. Cut after encoding, so a cut inside an escape is here too. */
  private readonly pieces = new Set<string>();
  private readonly base64Pieces = new Set<string>();
  /** Values and forms with fewer than PIECE, whole. */
  private readonly whole = new Set<string>();

  constructor(values: Iterable<string>) {
    const parts = new Set([...values].flatMap(partsOf));
    const forms = new Set(parts);
    for (const v of parts) {
      const escaped = escapedForms(v), base64 = [...base64Forms(v), bytesOf(v, "base64").replace(/=+$/, "")];
      for (const f of [...escaped, ...escaped.map(capitals), ...base64]) if (f.length >= MIN_FORM) forms.add(f);
      for (const f of [v, ...escaped]) this.addPieces(squash(f), this.pieces, PIECE);
      for (const f of base64) this.addPieces(squash(f), this.base64Pieces, BASE64_PIECE);
    }
    this.forms = [...forms];
  }

  private addPieces(s: string, to: Set<string>, size: number): void {
    if (s.length < size) { if (s.length >= MIN_VALUE) this.whole.add(s); return; }
    const folded = fold(s);
    for (let i = 0; i + size <= folded.length; i++) to.add(folded.slice(i, i + size));
  }

  /** Which characters of the text belong to a known value or one of its forms. */
  private known(text: string): Uint8Array {
    const edge = new Int32Array(text.length + 1), known = new Uint8Array(text.length);
    for (const f of this.forms) for (let i = text.indexOf(f); i >= 0; i = text.indexOf(f, i + 1)) { edge[i]! += 1; edge[i + f.length]! -= 1; }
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
    // One too short to be told from part of an ordinary word counts only as a whole word.
    for (const p of this.whole) for (let i = s.indexOf(p); i >= 0; i = s.indexOf(p, i + 1))
      if ((p.length >= MIN_FORM || (edges.has(i) && edges.has(i + p.length))) && left(i, p.length)) return true;
    return false;
  }

  /** The text that may be sent, or why none may. */
  check(raw: string): TextFields {
    if (raw.length > MAX_RAW) return { withheld: "too-large" };
    let text = plain(raw);
    if (new RegExp(`[\\w+./=-]{${MAX_RUN + 1}}`).test(text)) return { withheld: "secret-shape" };
    // Asked before the removal too: taking out one part of a secret can leave the rest of it too short to know.
    const known = this.known(text);
    if (this.hasPiece(text, known)) return { withheld: "secret-shape" };
    text = [...runs(text, known)].join("");
    if (this.hasPiece(text) || hasSecretShape(text)) return { withheld: "secret-shape" };
    const cut = text.length - MAX_TEXT;
    return cut > 0 ? { text: wellFormed(text.slice(cut)), cut } : { text };
  }
}
