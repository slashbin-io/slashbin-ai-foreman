import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";

/** Settings as a file holds them: parsed JSON, not yet checked. */
export type Settings = Record<string, unknown>;

const isObject = (v: unknown): v is Settings => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Two halves of one configuration as one. Blocks are joined key by key at every depth; anything else
 * (a list included) is one setting. A setting in both is refused by its full name, even when the values
 * agree: each has one owner, and a second copy is the one nobody updates.
 */
export function joinSettings(main: Settings, second: Settings): Settings {
  const both: string[] = [];
  const join = (a: Settings, b: Settings, path: string): Settings => Object.fromEntries(
    [...new Set([...Object.keys(a), ...Object.keys(b)])].map((key) => {
      if (!Object.hasOwn(b, key)) return [key, a[key]];
      if (!Object.hasOwn(a, key)) return [key, b[key]];
      const x = a[key];
      const y = b[key];
      if (isObject(x) && isObject(y)) return [key, join(x, y, `${path}${key}.`)];
      both.push(`${path}${key}`);
      return [key, x];
    }),
  );
  const joined = join(main, second, "");
  if (both.length) throw new Error(`set in both settings files: ${both.join(", ")}. Each setting goes in one of them.`);
  return joined;
}

/**
 * The settings in `mainPath`, joined with the file its `settingsFile` names, and their text: the main
 * file's own when it stands alone. Throws when the named file is missing or is not a JSON object.
 */
export function readSettings(mainPath: string): { settings: Settings; text: string } {
  const text = readFileSync(mainPath, "utf-8");
  let main: Settings;
  // The parser's own message quotes the file, which may hold a credential: say only which file.
  try { main = JSON.parse(text) as Settings; } catch { throw new Error(`${mainPath} is not valid JSON.`); }
  if (!isObject(main) || main.settingsFile === undefined) return { settings: main, text };

  if (typeof main.settingsFile !== "string" || main.settingsFile === "") {
    throw new Error(`settingsFile in ${mainPath} must be the path of a JSON file.`);
  }
  const path = resolve(dirname(mainPath), main.settingsFile.replace(/^~(?=$|\/)/, homedir()));
  let secondText: string;
  try {
    secondText = readFileSync(path, "utf-8");
  } catch (err) {
    const { code } = err as NodeJS.ErrnoException;
    throw new Error(`settingsFile ${path} ${code === "ENOENT" ? "not found" : `cannot be read (${code})`}; ${mainPath} names it.`);
  }
  let second: unknown;
  // The parser's own message quotes the file, which may hold a credential: say only which file.
  try { second = JSON.parse(secondText); } catch { throw new Error(`settingsFile ${path} is not valid JSON.`); }
  if (!isObject(second)) throw new Error(`settingsFile ${path} must hold a JSON object.`);

  const { settingsFile: _named, ...joined } = joinSettings(main, second);
  return { settings: joined, text: `${JSON.stringify(joined, null, 2)}\n` };
}
