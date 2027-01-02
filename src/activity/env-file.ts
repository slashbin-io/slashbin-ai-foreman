/**
 * The values a `.env`-style file gives a program (docs/activity.md "Text"). Node, a shell, npm, Docker and the many `.env`
 * readers disagree about escapes, line breaks inside quotes, a `$` and a carriage return. So none of them is imitated: a
 * file is read only when each line is one they all take alike, and any other file throws, since what it gives is not known.
 */

const unknown = (): never => { throw new Error("a settings file holds something other than plain one-line values"); };

/** Any space but a space, a tab and a line feed, any other control character, and what bytes that are no UTF-8 become. */
const ODD = /[^\S \t\n]|[\x00-\x08\x0e-\x1f\x7f-\x9f\ufffd]/;
const LINE = /^[ \t]*(?:export[ \t]+)?[\w.-]+[ \t]*=(.*)$/, NPM_LINE = /^[ \t]*[^\s=#;"'`[][^="'`]*=(.*)$/;
/** In a shell, a space on either side of the `=`, or a name no variable can have, makes the line a command. What a command does is not known. */
const SHELL_LINE = /^[ \t]*(?:export[ \t]+)?[A-Za-z_]\w*=(?![ \t]+\S)(.*)$/;
/** One pair of quotes around no other, with at most a comment after it. */
const QUOTED = /^[ \t]*(["'`])([^"'`]*)\1[ \t]*(?:[ \t]#[^"'`]*)?$/;
/** A value that is only a name. Some readers keep it as it stands. What others put in its place is no value of this line: it is another line's, or a variable the session was given. */
const ONLY_A_NAME = /^[ \t]*(["']?)(\$(?:[A-Za-z_]\w*|\{[A-Za-z_]\w*\}))\1[ \t]*$/;
/** An assignment turned off. No program reads it, but the session can. */
const OFF = /^[ \t]*[#;][#; \t]*(?:export[ \t]+)?[^\s=]+[ \t]*=(.*)$/;

/** `name`: the file's own, since `.envrc` is a shell script and `.npmrc` has names and comments of its own. */
export function envFileValues(name: string, content: string): string[] {
  const npm = name === ".npmrc", shell = name === ".envrc", text = content.replace(/^\ufeff/, "");
  if (ODD.test(text)) unknown();
  return text.split("\n").flatMap((line) => {
    if (/^[ \t]*(?:#|$)/.test(line) || (npm && /^[ \t]*;/.test(line))) {
      const was = (OFF.exec(line)?.[1] ?? "").trim(), word = was.split(/[ \t]/)[0]!;
      return [was, word].flatMap((v) => [v, v.replace(/^["'`]|["'`]$/g, "")]);
    }
    const raw = (npm ? NPM_LINE : shell ? SHELL_LINE : LINE).exec(line)?.[1] ?? unknown();
    const named = ONLY_A_NAME.exec(raw);
    if (named && !(npm && named[1] === "'")) return [raw, raw.trim(), named[2]!];
    const quoted = QUOTED.exec(raw);
    if (quoted) {
      if (/[\\$]/.test(raw)) unknown();
      // npm reads what single quotes hold as JSON and can end a value at a mark inside quotes. A backtick runs a command in a shell.
      if ((npm && (quoted[1] !== '"' || /[#;]/.test(raw))) || (shell && quoted[1] === "`")) unknown();
      return [raw, raw.trim(), quoted[2], quoted[2].trim()];
    }
    const value = raw.replace(/[ \t]#.*$/, "").trim(), ends = [...value.matchAll(/[\s#;&|<>()]/g)].map((m) => value.slice(0, m.index));
    // An escape, a `$`, a quote that is not one pair around it all, a second assignment on the line, a script's own syntax.
    if (/[\\$"'`]/.test(value) || /[\s;]\w+=/.test(value) || (shell && !/^[\w.,:/@%+=-]*$/.test(value)) || ends.length > 50) unknown();
    // Readers end an unquoted value at different marks. What an address's query holds is a value of its own.
    return [raw, raw.trim(), value, ...ends, ...[...value.matchAll(/[?&][^=&#]*=([^&#]*)/g)].map((m) => m[1])];
  });
}
