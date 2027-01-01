import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { cliCredentialsPath } from "../session/confine.js";
import { secretValues, type SpawnOptions } from "../session/env.js";
import type { TextFields, Withheld } from "./line.js";
import { logsHeaders } from "./otlp.js";
import { SecretRemover } from "./secrets.js";

/** What of `raw` a line may carry. Undefined means the step printed nothing that is ever sent. */
export type TextPolicy = (raw: string | undefined) => TextFields;

/** Process-wide: whether text may be sent at all (`otel.text`). */
let on = false;
export function setTextOn(value: boolean): void { on = value; }
export const textIsOn = (): boolean => on;

/** Settings that are not secrets and would match ordinary text. Only this near the top of the file: deeper, as in `env`, the names are the user's own. */
const NOT_SECRET: ReadonlySet<string> = new Set(["type", "command", "subscriptionType", "rateLimitTier", "scopes"]), NOT_SECRET_DEPTH = 3;

/** Every string in a JSON file, or under one of its keys. None when there is no such file; one that cannot be read throws. */
function stringsIn(path: string, key?: string): string[] {
  const walk = (v: unknown, depth = 1): string[] =>
    typeof v === "string" ? [v] : typeof v === "object" && v !== null ? Object.entries(v).flatMap(([k, x]) => (!key && depth <= NOT_SECRET_DEPTH && NOT_SECRET.has(k) ? [] : walk(x, depth + 1))) : [];
  let json: string;
  try { json = readFileSync(path, "utf8"); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return []; throw e; }
  const all = JSON.parse(json) as Record<string, unknown> | null;
  return walk(key ? all?.[key] : all);
}

/** The checkout's own tool servers and variables, which Claude Code loads besides what it is given. */
const PROJECT_TOOL_SERVERS = ".mcp.json", PROJECT_SETTINGS = /^settings(?:\.local)?\.json$/;
const LOCAL_SETTINGS = /^\.(?:env(?:\..+)?|envrc|dev\.vars|npmrc)$/;
/** The values in the checkout's own settings files: the session can read those too. */
function checkoutValues(dir: string, depth = 3): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.name === PROJECT_TOOL_SERVERS) return stringsIn(path);
    if (basename(dir) === ".claude" && PROJECT_SETTINGS.test(e.name)) return stringsIn(path, "env");
    if (e.isDirectory()) return depth > 1 && e.name !== "node_modules" && e.name !== ".git" ? checkoutValues(path, depth - 1) : [];
    if (!LOCAL_SETTINGS.test(e.name) || !statSync(path).isFile()) return [];
    return readFileSync(path, "utf8").split("\n").flatMap((l) => {
      const v = /^[^#=]+=\s*(.+)$/.exec(l)?.[1]?.trim().replace(/^(["'])(.*)\1$/, "$2");
      return v && v.length >= 8 ? [v] : [];
    });
  });
}

/** A file or folder that is here, or a `:` list of them, is no secret, and its name is in most output. */
const isPath = (v: string, dir: string): boolean => v.split(":").every((p) => p.includes("/") && existsSync(resolve(dir, p)));

/**
 * Every secret the Foreman knows a fenced session can read: its GitHub token, the variables it is given, the model
 * sign-in, the tool-server settings and the checkout's settings files; and the Foreman's own, which it should never see.
 */
function knownSecrets(opts: SpawnOptions): () => SecretRemover {
  const signIn = cliCredentialsPath();
  const values = new Set<string>([
    ...(opts.ghToken ? [opts.ghToken] : []),
    ...(opts.sessionEnv ?? []).flatMap((n) => process.env[n] ?? []),
    ...Object.entries(opts.extraEnv ?? {}).flatMap(([k, v]) => (k.startsWith("FOREMAN_") ? [] : [v])),
    ...secretValues(opts.sessionEnv ?? []).map((s) => s.value),
    ...Object.values(logsHeaders()),
    ...(opts.mcpConfig ? stringsIn(opts.mcpConfig) : []),
    ...checkoutValues(opts.cwd),
    ...stringsIn(signIn),
  ].filter((v) => !isPath(v, opts.cwd)));
  let remover: SecretRemover | undefined;
  // The sign-in is renewed while sessions run, so it is read again each time. An older one is still a secret.
  return () => {
    const before = values.size;
    for (const v of stringsIn(signIn)) values.add(v);
    return (remover = remover && values.size === before ? remover : new SecretRemover(values));
  };
}

/** Decides, for one build session, what its lines may carry. `fenced`: it really runs inside the fence. */
export function sessionText(opts: SpawnOptions, fenced: boolean): TextPolicy {
  const withhold = (withheld: Withheld): TextPolicy => () => ({ withheld });
  // A session that began with text off never sends any: what it can read was not looked at.
  if (!on) return withhold("off");
  if (!fenced) return withhold("not-fenced");
  if (!opts.activityText) return withhold("repo-not-marked");
  let secrets: () => SecretRemover;
  try { secrets = knownSecrets(opts); } catch { return withhold("secrets-unknown"); }
  return (raw) => {
    if (!on) return { withheld: "off" };
    if (!raw) return { withheld: "not-command-output" };
    try { return secrets().check(raw); } catch { return { withheld: "secrets-unknown" }; }
  };
}
