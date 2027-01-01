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
const REMOVED = "[***]";

/** Half a surrogate pair becomes the replacement character. */
const wellFormed = (s: string): string => s.replace(/[\ud800-\udfff]/gu, "\ufffd");
const bytesOf = (v: string, enc: "base64" | "base64url" | "hex"): string => Buffer.from(v).toString(enc);

/** A value, and the parts of it that are secrets on their own: the token in `Bearer …`, each line of a key, a URL's password. */
function partsOf(value: string): string[] {
  const whole = value.trim();
  const passwords = [...whole.matchAll(/:\/\/[^\s:/@]*:([^\s@/]+)@/g)].flatMap((m) => { try { return [m[1]!, decodeURIComponent(m[1]!)]; } catch { return [m[1]!]; } });
  return [whole, ...passwords].filter((v) => v.length >= MIN_VALUE).concat(whole.split(/[\s=,;&?:@]+/).filter((v) => v.length >= MIN_FORM));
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
const squash = (s: string): string => s.replace(/[^A-Za-z0-9]+/g, "");
/** Looks made by a machine: a fragment of ordinary words would match ordinary text. */
const mixed = (s: string): boolean => (/[a-z]/.test(s) && /[A-Z]/.test(s)) || (/[A-Za-z]/.test(s) && /\d/.test(s));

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

export class SecretRemover {
  /** Every form removed on sight, longest first so a form containing another goes whole. */
  private readonly forms: readonly string[];
  /** Short runs of each form's letters and digits, by length: one left after the removal means part of a secret is there. */
  private readonly fragments = new Map<number, Set<string>>();

  constructor(values: Iterable<string>) {
    const parts = new Set([...values].flatMap(partsOf));
    const forms = new Set(parts);
    for (const v of parts) {
      const encoded = [[12, [v, ...escapedForms(v)]], [16, base64Forms(v)], [24, hexForms(v)]] as const;
      for (const [size, list] of encoded) for (const f of list) {
        if (f.length < MIN_FORM) continue;
        forms.add(f);
        this.addFragments(squash(f), size);
      }
    }
    this.forms = [...forms].sort((a, b) => b.length - a.length);
  }

  private addFragments(form: string, size: number): void {
    const n = Math.min(size, form.length);
    if (n < MIN_FORM) return;
    const set = this.fragments.get(n) ?? this.fragments.set(n, new Set()).get(n)!;
    for (let i = 0; i + n <= form.length; i++) {
      const f = form.slice(i, i + n);
      if (n === form.length || mixed(f)) set.add(f);
    }
  }

  private hasFragment(text: string): boolean {
    const s = squash(text);
    for (const [n, set] of this.fragments) for (let i = 0; i + n <= s.length; i++) if (set.has(s.slice(i, i + n))) return true;
    return false;
  }

  /** The text that may be sent, or why none may. */
  check(raw: string): TextFields {
    if (raw.length > MAX_RAW) return { withheld: "too-large" };
    let text = plain(raw);
    if (new RegExp(`[\\w+./=-]{${MAX_RUN + 1}}`).test(text)) return { withheld: "secret-shape" };
    for (const f of this.forms) if (text.includes(f)) text = text.split(f).join(REMOVED);
    if (this.hasFragment(text) || hasSecretShape(text)) return { withheld: "secret-shape" };
    const cut = text.length - MAX_TEXT;
    return cut > 0 ? { text: wellFormed(text.slice(cut)), cut } : { text };
  }
}
