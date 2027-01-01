/**
 * The values a `.env`-style file gives a program (docs/activity.md "Text"). Node, a shell, npm, Docker and the many `.env`
 * readers disagree about escapes, line breaks inside quotes, a `$` and a carriage return. So none of them is imitated: a
 * file is read only when each line is one they all take alike, and any other file throws, since what it gives is not known.
 */

const unknown = (): never => { throw new Error("a settings file holds something other than plain one-line values"); };

/** Any space but a space, a tab and a line feed, any other control character, and what bytes that are no UTF-8 become. */
const ODD = /[^\S \t\n]|[\x00-\x08\x0e-\x1f\x7f-\x9f\ufffd]/;
const LINE = /^[ \t]*(?:export[ \t]+)?[\w.-]+[ \t]*=(.*)$/, NPM_LINE = /^[ \t]*[^\s=#;"'`[][^="'`]*=(.*)$/;
/** One pair of quotes around no other, with at most a comment after it. */
const QUOTED = /^[ \t]*(["'`])([^"'`]*)\1[ \t]*(?:[ \t]#[^"'`]*)?$/;
/** A value that is only a name: what it stands for is not in this file. */
const ONLY_A_NAME = /^\s*(["']?)\$(?:\w+|\{\w+\})\1\s*$/;

/** `name`: the file's own, since `.envrc` is a shell script and `.npmrc` has names and comments of its own. */
export function envFileValues(name: string, content: string): string[] {
  const npm = name === ".npmrc", shell = name === ".envrc", text = content.replace(/^\ufeff/, "");
  if (ODD.test(text)) unknown();
  return text.split("\n").flatMap((line) => {
    if (/^[ \t]*(?:#|$)/.test(line) || (npm && /^[ \t]*;/.test(line))) return [];
    const raw = (npm ? NPM_LINE : LINE).exec(line)?.[1] ?? unknown();
    if (ONLY_A_NAME.test(raw)) return [];
    const quoted = QUOTED.exec(raw);
    if (quoted) {
      if (/[\\$]/.test(raw)) unknown();
      // npm reads what single quotes hold as JSON, and a backtick runs a command in a shell.
      if ((npm && quoted[1] !== '"') || (shell && quoted[1] === "`")) unknown();
      return [raw, raw.trim(), quoted[2], quoted[2].trim()];
    }
    const value = raw.replace(/[ \t]#.*$/, "").trim(), ends = [...value.matchAll(/[\s#;&|<>()]/g)].map((m) => value.slice(0, m.index));
    // An escape, a `$`, a quote that is not one pair around it all, a second assignment on the line, a script's own syntax.
    if (/[\\$"'`]/.test(value) || /[\s;]\w+=/.test(value) || (shell && !/^[\w.,:/@%+=-]*$/.test(value)) || ends.length > 50) unknown();
    // Readers end an unquoted value at different marks. What an address's query holds is a value of its own.
    return [raw, raw.trim(), value, ...ends, ...[...value.matchAll(/[?&][^=&#]*=([^&#]*)/g)].map((m) => m[1])];
  });
}
