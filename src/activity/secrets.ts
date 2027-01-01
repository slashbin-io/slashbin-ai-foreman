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
/** So many letters and digits of a secret in a row, plain or encoded, withhold the text. */
const PIECE = 12;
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
const hexForms = (v: string): string[] => [bytesOf(v, "hex"), bytesOf(v, "hex").toUpperCase()];
const escapedForms = (v: string): string[] => {
  const percent = encodeURIComponent(wellFormed(v));
  return [percent, percent.replace(/%../g, (x) => x.toLowerCase()), JSON.stringify(v).slice(1, -1)];
};

/** Letters and digits only, so spaces, line breaks, colons or quotes put between a secret's characters do not hide it. */
const squash = (s: string): string => s.replace(/[^\p{L}\p{N}]+/gu, "");

/** Every stretch of `v` with PIECE letters and digits in it, or all of `v` when it has no more than that. */
function piecesOf(v: string): string[] {
  const chars = [...v], at = chars.flatMap((c, i) => (squash(c) ? [i] : []));
  if (at.length <= PIECE) return [v];
  return at.slice(PIECE - 1).map((end, i) => chars.slice(at[i]!, end + 1).join(""));
}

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
  .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?/g, "").replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
  .replace(/\r\n/g, "\n").replace(/[^\P{Cc}\n\t]|\p{Cf}/gu, ""));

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
  /** The letters and digits of every piece of a secret, plain and encoded, by their first MIN_FORM characters. */
  private readonly pieces = new Map<string, Set<string>>();
  /** Those of values and forms too short for that: they count only as whole words, or ordinary text would match. */
  private readonly short = new Set<string>();

  constructor(values: Iterable<string>) {
    const parts = new Set([...values].flatMap(partsOf));
    const forms = new Set(parts);
    for (const v of parts) {
      for (const f of [...escapedForms(v), ...base64Forms(v), ...hexForms(v)]) if (f.length >= MIN_FORM) forms.add(f);
      for (const p of piecesOf(v)) for (const f of [p, ...escapedForms(p), ...base64Forms(p), ...hexForms(p)]) this.addPiece(squash(f));
      this.addPiece(squash(bytesOf(v, "base64")));
    }
    this.forms = [...forms];
  }

  private addPiece(p: string): void {
    if (p.length < MIN_FORM) { if (p.length >= MIN_VALUE) this.short.add(p); return; }
    const key = p.slice(0, MIN_FORM), same = this.pieces.get(key);
    if (same) same.add(p); else this.pieces.set(key, new Set([p]));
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
    const left = (i: number, n: number) => gone[i + n]! - gone[i]! < n;
    for (let i = 0; i + MIN_FORM <= s.length; i++) for (const p of this.pieces.get(s.slice(i, i + MIN_FORM)) ?? []) if (s.startsWith(p, i) && left(i, p.length)) return true;
    for (const p of this.short) for (let i = s.indexOf(p); i >= 0; i = s.indexOf(p, i + 1)) if (edges.has(i) && edges.has(i + p.length) && left(i, p.length)) return true;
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
