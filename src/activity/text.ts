import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { cliCredentialsPath } from "../session/confine.js";
import { secretValues, type SpawnOptions } from "../session/env.js";
import { envFileValues } from "./env-file.js";
import type { TextFields, Withheld } from "./line.js";
import { logsHeaders } from "./otlp.js";
import { SecretRemover } from "./secrets.js";

/** What of `raw` a line may carry. Undefined means the step printed nothing that is ever sent. */
export type TextPolicy = (raw: string | undefined) => TextFields;

/** Process-wide: whether text may be sent at all (`otel.text`). */
let on = false;
export function setTextOn(value: boolean): void { on = value; }
export const textIsOn = (): boolean => on;

type Json = Record<string, unknown>;
/** A JSON settings file. None when there is no such file; one that cannot be read throws. */
function settings(path: string): Json {
  let json: string;
  try { json = readFileSync(path, "utf8"); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return {}; throw e; }
  return fieldsOf(JSON.parse(json));
}
const fieldsOf = (v: unknown): Json => (typeof v === "object" && v !== null ? (v as Json) : {});
const strings = (v: unknown): string[] => (typeof v === "string" ? [v] : typeof v === "number" ? [String(v)] : Object.values(fieldsOf(v)).flatMap(strings));
/** Every string but those of the entries under `names`, which are not secrets and would match ordinary text. They are skipped at this level only: deeper, and for a server's own name, the word is the user's. */
const stringsBut = (v: unknown, names: readonly string[]): string[] => (typeof v === "string" ? [v] : Object.entries(fieldsOf(v)).flatMap(([k, x]) => (names.includes(k) ? [] : strings(x))));

const signInStrings = (path: string): string[] => Object.values(settings(path)).flatMap((v) => stringsBut(v, ["subscriptionType", "rateLimitTier", "scopes"]));

/** `arg` without the folders it shares with the checkout at its start. Where the checkout is, is no secret, and is in most output. */
function withoutPlace(arg: string, checkout: string): string {
  const a = arg.split("/"), c = checkout.split("/");
  let n = 0;
  while (n < a.length && a[n] === c[n]) n++;
  return a.slice(n).join("/");
}
/** A tool server's strings, but for what kind it is and the program it runs. Only an argument loses its place: a variable or a header is a secret whatever it names. */
function toolServerStrings(path: string, checkout: string): string[] {
  const { mcpServers, ...rest } = settings(path);
  return [...strings(rest), ...(typeof mcpServers === "string" ? [mcpServers] : Object.values(fieldsOf(mcpServers))).flatMap((server) => {
    const args = fieldsOf(server).args;
    return [...stringsBut(server, ["type", "command", "args"]), ...(Array.isArray(args) ? args.map((a) => (typeof a === "string" ? withoutPlace(a, checkout) : a)) : [args]).flatMap(strings)];
  })];
}

/** The checkout's own tool servers and variables, which Claude Code loads besides what it is given. */
const PROJECT_TOOL_SERVERS = ".mcp.json", PROJECT_SETTINGS = /^settings(?:\.local)?\.json$/;
const LOCAL_SETTINGS = /^\.(?:env(?:\..+)?|envrc|dev\.vars|npmrc)$/;
/**
 * The values in the checkout's own settings files: the session can read those too. A link is followed as the session would
 * follow it; one that leads back to a folder it is in throws. `above`: the real paths of the folders being read.
 */
function checkoutValues(dir: string, checkout = dir, depth = 3, above: readonly string[] = []): string[] {
  const here = realpathSync(dir), inside = [...above, here];
  if (above.includes(here)) throw new Error("a folder link in the checkout leads back to itself");
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name), isSettings = basename(dir) === ".claude" && PROJECT_SETTINGS.test(name);
    if (name === PROJECT_TOOL_SERVERS) return toolServerStrings(path, checkout);
    if (isSettings) return strings(settings(path).env);
    const isLocal = LOCAL_SETTINGS.test(name), kind = statSync(path, { throwIfNoEntry: false });
    if (!kind) { if (isLocal || name === ".claude") throw new Error("a settings link in the checkout leads nowhere"); return []; }
    if (kind.isDirectory()) return depth > 1 && name !== "node_modules" && name !== ".git" ? checkoutValues(path, checkout, depth - 1, inside) : [];
    return isLocal && kind.isFile() ? envFileValues(name, readFileSync(path, "utf8")) : [];
  });
}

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
    ...(opts.mcpConfig ? toolServerStrings(opts.mcpConfig, opts.cwd) : []),
    ...checkoutValues(opts.cwd),
    ...signInStrings(signIn),
  ]);
  let remover: SecretRemover | undefined;
  // The sign-in is renewed while sessions run, so it is read again each time. An older one is still a secret.
  return () => {
    const before = values.size;
    for (const v of signInStrings(signIn)) values.add(v);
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
