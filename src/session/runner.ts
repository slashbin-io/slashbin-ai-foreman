import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, createWriteStream, type WriteStream } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { RepoConfig } from "../config.js";
import type { Logger } from "../logger.js";
import { redactAll } from "../redact.js";
import { isUntrustedWarning, type ClaudeTrust } from "../claude-trust.js";
import { contractBlock, contractReaderPath } from "../handoff-contract.js";
import { SESSION_SECRET_GATE, sessionSettings } from "./secret-gate.js";
import { buildSessionEnv, createStreamRedactor, secretValues, type SpawnOptions } from "./env.js";
import { currentActivity } from "../activity/session.js";
import { StreamOutput } from "../activity/stream.js";
import { raiseCondition, clearCondition } from "../conditions.js";
import { sessionText } from "../activity/text.js";
import { confineBwrap, confineCommand, createSessionHome, removeSessionHome, writeSessionGitConfig } from "./confine.js";

const FOREMAN_OVERRIDES = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  ".claude",
  "system-prompt-overrides.md"
);

/** Process-wide: the secret-gate notice is logged once per process. */
let secretGateLogged = false;

/**
 * Describe a non-zero exit WITHOUT letting stderr impersonate the root cause.
 *
 * The previous form was `stderr || stdoutTail || exitCode`, which put stderr
 * FIRST. The Claude CLI writes benign startup noise to stderr on every run — an
 * untrusted-workspace notice, deprecation warnings — so whenever a run failed
 * for an unrelated reason, that noise became the entire reported error and the
 * real cause was never recorded anywhere.
 *
 * Observed 2026-08-04 on worker cycle 1519: the run died 12.5
 * minutes in and was reported as
 * `Implementation failed: Ignoring 5 permissions.allow entries ...`.
 * The identical warning appears on cycle 1520, which SUCCEEDED — so it could
 * not have been the cause, and the actual reason is unrecoverable. The owner brought
 * that message in as the failure; it was never even a symptom.
 *
 * The fix is precedence and labelling, not suppression: lead with the one
 * unambiguous fact (the exit code), then the agent's own output, then stderr
 * clearly marked as context. A warning can no longer appear alone, so it can no
 * longer read as a diagnosis.
 */
export function describeSpawnFailure(result: { exitCode: number | null; stdout: string; stderr: string }): string {
  // A null exit code means the process was terminated by a signal rather than
  // returning — the OOM-killer and an abort both land here. "exit code null"
  // would read as a missing value; say what actually happened.
  const parts = [
    result.exitCode === null
      ? "terminated by signal (no exit code — killed, not returned)"
      : `exit code ${result.exitCode}`,
  ];
  const stdoutTail = result.stdout.trim().slice(-500);
  if (stdoutTail) parts.push(`stdout tail: ${stdoutTail}`);
  const stderrMsg = result.stderr.trim().slice(-500);
  if (stderrMsg) parts.push(`stderr (context, not necessarily the cause): ${stderrMsg}`);
  return parts.join(" | ");
}

/**
 * Transcript destination for a phase run, mirroring the review phase's layout
 * (`logs/review/<repo>-cycleN-<ts>.log`).
 *
 * Implement and revise kept no transcript at all, so a failed implementation was
 * unanalysable the moment it ended — there was nothing to read back. That is why
 * cycle 1519's real failure is gone for good.
 */
export function phaseTranscriptPath(phase: string, repoName: string): string {
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  return join(process.cwd(), "logs", phase, `${repoName}-${ts}.log`);
}

export interface SpawnResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
}

/**
 * Server names in an MCP client config. Names only — the file carries bearer
 * tokens and nothing from it but the keys is ever logged. A missing or
 * unreadable file yields none, which leaves the session exactly as before.
 */
export function mcpServerNames(path: string, logger: Logger): string[] {
  if (!existsSync(path)) return [];
  try {
    const data = JSON.parse(readFileSync(path, "utf8")) as { mcpServers?: Record<string, unknown> };
    return Object.keys(data.mcpServers ?? {}).filter((n) => /^[\w-]+$/.test(n));
  } catch {
    logger.warn(`Builder MCP config at ${path} is unreadable — running the builder without it`);
    return [];
  }
}

/**
 * Low-level Claude CLI spawn. All callers go through this so the timeout/abort/
 * stream-capture behavior is shared. The per-call options carry cwd, token, and
 * tool surface — implement/revise run in the service repo under the Foreman
 * token. Review is not a Claude session at all: the Tech Lead runs it (reviewViaTechLead).
 */
export async function spawnClaudeWithOptions(
  prompt: string,
  opts: SpawnOptions,
  logger: Logger,
  abortSignal?: AbortSignal
): Promise<SpawnResult> {
  // Every builder session — implement, revise, custom stage — carries the shared
  // handoff contract (EM#614), or an explicit CONTRACT UNAVAILABLE naming why.
  // The EM checkout comes from the daemon env (AI_AGENT_EM_REPO_PATH), the only
  // place a builder spawn can see it.
  prompt = `${prompt}\n\n${contractBlock(contractReaderPath(process.env.AI_AGENT_EM_REPO_PATH))}`;
  const args = [
    "--print",
    "--max-turns", String(opts.maxTurns),
    "--dangerously-skip-permissions",
  ];

  // Every session runs under the secret gate. A missing hook file is a broken
  // install, not a reason to run ungated quietly — say so on every spawn.
  if (existsSync(SESSION_SECRET_GATE)) {
    args.push("--settings", sessionSettings());
    if (!secretGateLogged) {
      logger.info(`Session secret gate on: ${SESSION_SECRET_GATE}`);
      secretGateLogged = true;
    }
  } else {
    logger.error(`Session secret gate MISSING (${SESSION_SECRET_GATE}) — this session can print credentials`);
  }

  // Overrides for the harness defaults that fight how a non-interactive builder
  // has to behave (.claude/system-prompt-overrides.md in THIS repo).
  //
  // Resolved from this file's own location, never from cwd: every run happens
  // inside a service-repo checkout, so a cwd-relative lookup would silently find
  // nothing on every cycle and the flag would never be passed.
  //
  // This only APPENDS. It does not outrank the default prompt by any mechanism —
  // later and more specific text is persuasion, not precedence. Anything that must
  // not happen belongs in a PreToolUse hook that blocks.
  if (existsSync(FOREMAN_OVERRIDES)) {
    args.push("--append-system-prompt-file", FOREMAN_OVERRIDES);
  }

  // With activity on (docs/activity.md) the session prints its tool calls as it makes them. StreamOutput turns them into
  // steps and hands back the text a plain run prints, so the transcript and every reader of stdout are unchanged.
  const activity = currentActivity();
  if (activity) {
    args.push("--output-format", "stream-json", "--verbose");
  }

  if (opts.model) {
    args.push("--model", opts.model);
  }

  const allowedTools = [...opts.allowedTools];
  if (opts.mcpConfig) {
    const servers = mcpServerNames(opts.mcpConfig, logger);
    if (servers.length > 0) {
      args.push("--mcp-config", opts.mcpConfig);
      allowedTools.push(...servers.map((s) => `mcp__${s}`));
    }
  }

  if (allowedTools.length > 0) {
    args.push("--allowedTools", allowedTools.join(","));
  }

  const env = buildSessionEnv(opts);

  // Fenced (`confineSessions`, #404): the session starts inside bubblewrap with a scratch home of its own,
  // bound at the host home's path. Its git config gets the identity, the SSH-to-HTTPS rewrite and the token
  // credential helper; its trust lands in the scratch home's .claude.json, where the fenced CLI looks. The
  // files it is started with from this install are carried in read-only. A fence that cannot be set up fails
  // the session; it never runs open.
  let launch: { bin: string; args: string[] } = { bin: "claude", args };
  let trustEnv: Record<string, string> = env;
  let sessionHome: string | null = null;
  if (opts.confine) {
    try {
      sessionHome = await createSessionHome();
      await writeSessionGitConfig(sessionHome);
      trustEnv = { ...env, HOME: sessionHome };
      const read = [SESSION_SECRET_GATE, FOREMAN_OVERRIDES, ...(opts.mcpConfig ? [opts.mcpConfig] : [])];
      launch = confineCommand("claude", args, { cwd: opts.cwd, home: sessionHome, read, bwrap: confineBwrap() });
    } catch (err) {
      if (sessionHome) await removeSessionHome(sessionHome).catch(() => {});
      const message = `Confined session could not start: ${err instanceof Error ? err.message : String(err)}`;
      logger.error(message);
      raiseCondition("session-not-started", "sessions", redactAll(message, secretValues(opts.sessionEnv ?? [])), logger);
      return { stdout: "", stderr: message, exitCode: -1, timedOut: false };
    }
  }

  const text = activity && sessionText(opts, sessionHome !== null);
  const stream = activity && text && new StreamOutput(activity.source(), opts.maxTurns, text);

  let transcript: WriteStream | null = null;
  if (opts.transcriptPath) {
    try {
      mkdirSync(dirname(opts.transcriptPath), { recursive: true });
      transcript = createWriteStream(opts.transcriptPath, { flags: "a" });
      const argsForLog = args;
      transcript.write(
        `# claude invocation @ ${new Date().toISOString()}\n` +
        `# cwd=${opts.cwd}${sessionHome ? " (confined)" : ""}\n` +
        `# args=${JSON.stringify(argsForLog)}\n` +
        `# prompt:\n${prompt}\n\n===== STREAM =====\n`
      );
    } catch (err) {
      logger.warn(`Failed to open transcript ${opts.transcriptPath}: ${err instanceof Error ? err.message : String(err)}`);
      transcript = null;
    }
  }

  // Claude Code ignores an untrusted checkout's .claude/settings.json and .mcp.json
  // and only says so on stderr. Trust it first — under the session's own HOME /
  // CLAUDE_CONFIG_DIR, which is where this session will look (src/claude-trust.ts).
  opts.trust.ensure(opts.cwd, logger, trustEnv);

  // Everything the child prints is redacted at each sink — transcript, logger
  // lines, and the stdout/stderr handed back (which feed trailer parsing and
  // describeSpawnFailure, whose tails become logged errors). The allowlist keeps
  // the other secrets out of the session; these values are the ones it may hold.
  const secrets = secretValues(opts.sessionEnv ?? []);
  const outRedactor = createStreamRedactor(secrets);
  const errRedactor = createStreamRedactor(secrets);
  let stderrLine = "";
  let untrustedSeen = false;
  const warnStderr = (line: string) => {
    if (!line) return;
    logger.warn(`[claude stderr] ${redactAll(line, secrets)}`);
    // Still untrusted despite the check above (trust off, unparseable config, or a
    // concurrent rewrite dropped it): name the path and trust it so the NEXT
    // session in this checkout is clean. This session is not re-run.
    if (!untrustedSeen && isUntrustedWarning(line)) {
      untrustedSeen = true;
      if (opts.trust.isEnabled()) {
        logger.warn(`Claude Code reports ${opts.cwd} is not trusted — this session ran without the repo's .claude/settings.json and .mcp.json; trusting it for the next one`);
        const outcome = opts.trust.ensure(opts.cwd, logger, trustEnv, "untrusted warning on stderr");
        if (outcome === "already") {
          logger.warn(`Claude Code trust: ${opts.cwd} is already marked trusted in the config this session reads, yet Claude Code still reports it untrusted — check HOME / CLAUDE_CONFIG_DIR in sessionEnv`);
        }
      } else {
        logger.warn(`Claude Code reports ${opts.cwd} is not trusted, and trustManagedRepos is off — trust it yourself or the repo's .claude/settings.json and .mcp.json are ignored`);
      }
    }
  };

  return new Promise<SpawnResult>((resolve) => {
    let stdout = "";
    let stderr = "";
    let child: ChildProcess | null = null;
    let timedOut = false;
    let finished = false;

    const finish = (r: SpawnResult) => {
      if (finished) return;
      finished = true;
      const failed = r.timedOut || r.exitCode !== 0;
      // The whole output: a part cut out of it first could hold half a secret.
      activity?.exited(r.exitCode, r.timedOut, text?.(failed ? [r.stdout, r.stderr].filter(Boolean).join("\n") : undefined));
      if (sessionHome) {
        const home = sessionHome;
        sessionHome = null;
        removeSessionHome(home).catch((err) =>
          logger.warn(`Failed to remove session home ${home}: ${err instanceof Error ? err.message : String(err)}`));
      }
      warnStderr(stderrLine);
      stderrLine = "";
      if (transcript) {
        transcript.write(outRedactor.flush());
        const errTail = errRedactor.flush();
        if (errTail) transcript.write(`[stderr] ${errTail}`);
        transcript.write(`\n===== END (exit=${r.exitCode}${r.timedOut ? ", timedOut" : ""}) @ ${new Date().toISOString()} =====\n`);
        transcript.end();
        transcript = null;
      }
      resolve({ ...r, stdout: redactAll(r.stdout, secrets), stderr: redactAll(r.stderr, secrets) });
    };

    // Aborted before it began: nothing is spawned (an abort listener added now would never fire).
    if (abortSignal?.aborted) {
      logger.warn("Claude CLI not started: aborted before it began");
      finish({ stdout, stderr: "aborted before it started", exitCode: null, timedOut: false });
      return;
    }

    const timeout = setTimeout(() => {
      timedOut = true;
      logger.warn(
        `Claude CLI timed out after ${opts.maxDurationMs}ms` +
        (opts.runLabel ? ` — ${opts.runLabel}` : ""),
      );
      if (child) {
        child.kill("SIGTERM");
        setTimeout(() => {
          if (child && !child.killed) child.kill("SIGKILL");
        }, 10_000);
      }
    }, opts.maxDurationMs);

    const onAbort = () => {
      logger.warn("Claude CLI aborted");
      if (child) child.kill("SIGTERM");
    };
    if (abortSignal) {
      abortSignal.addEventListener("abort", onAbort, { once: true });
    }

    // Whether the agent started (src/conditions.ts). Unfenced, the spawn says so. Fenced, the spawn is only the
    // fence's: the agent started once it printed, or ended in any way but the fence's own refusal.
    const notStarted = (why: string) => raiseCondition("session-not-started", "sessions", redactAll(why.trim(), secrets), logger);
    const started = () => clearCondition("session-not-started", "sessions", logger);
    let spawned = false;
    try {
      child = spawn(launch.bin, launch.args, {
        cwd: opts.cwd,
        env,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (err) {
      notStarted(err instanceof Error ? err.message : String(err));
      throw err;
    }
    child.on("spawn", () => {
      spawned = true;
      if (!opts.confine) started();
    });

    // The prompt goes in on stdin, never argv: one argv string over 128 KB
    // (MAX_ARG_STRLEN) fails the spawn with E2BIG, and a served review bar can
    // push a builder prompt past that. `claude --print` reads stdin when no
    // positional prompt is given. A child that exits before reading closes the
    // pipe; that EPIPE is not an error here, the exit code reports the outcome.
    child.stdin?.on("error", () => {});
    child.stdin?.end(prompt);

    const onStdout = (text: string) => {
      stdout += text;
      if (text && opts.confine) started();
      transcript?.write(outRedactor.push(text));
    };
    child.stdout?.on("data", (data: Buffer) => onStdout(stream ? stream.push(data) : data.toString()));

    child.stderr?.on("data", (data: Buffer) => {
      const text = data.toString();
      stderr += text;
      const safe = errRedactor.push(text);
      if (safe) transcript?.write(`[stderr] ${safe}`);
      // One logger line per COMPLETE line, so a value split across two chunks
      // is whole when it is redacted; the remainder is emitted in finish().
      const lines = (stderrLine + text).split("\n");
      stderrLine = lines.pop() ?? "";
      for (const line of lines) warnStderr(line);
    });

    child.on("error", (err) => {
      clearTimeout(timeout);
      if (abortSignal) abortSignal.removeEventListener("abort", onAbort);
      if (!spawned) notStarted(err.message);
      finish({ stdout, stderr: err.message, exitCode: -1, timedOut: false });
    });

    child.on("close", (code) => {
      clearTimeout(timeout);
      if (abortSignal) abortSignal.removeEventListener("abort", onAbort);
      child = null;
      if (stream) onStdout(stream.end());
      if (opts.confine && spawned) {
        const said = stderr.split("\n").filter((l) => l.trim());
        if (code !== 0 && !stdout && said.length > 0 && said.every((l) => l.startsWith("bwrap:"))) notStarted(stderr);
        else started();
      }
      finish({ stdout, stderr, exitCode: code, timedOut });
    });
  });
}

/**
 * Backward-compatible spawn for implement/revise: runs in the service repo under
 * the Foreman token with the narrow tool set, final-text output, no transcript.
 */
export function spawnClaude(
  trust: ClaudeTrust,
  prompt: string,
  config: RepoConfig,
  logger: Logger,
  abortSignal?: AbortSignal,
  transcriptPath?: string,
  extraEnv?: Record<string, string>,
): Promise<SpawnResult> {
  return spawnClaudeWithOptions(
    prompt,
    {
      trust,
      cwd: config.repoPath,
      ...(extraEnv ? { extraEnv } : {}),
      sessionEnv: config.sessionEnv,
      ghToken: process.env.FOREMAN_GITHUB_TOKEN,
      triggerLabel: config.triggerLabel,
      lifecycleLabels: config.lifecycleLabels,
      github: config.github,
      model: config.model,
      allowedTools: config.allowedTools,
      mcpConfig: config.builderMcpConfig,
      maxTurns: config.maxTurns,
      maxDurationMs: config.maxDurationMs,
      transcriptPath,
      confine: config.confineSessions,
      activityText: config.activityText,
    },
    logger,
    abortSignal
  );
}

/**
 * Render a review run's wall-clock budget as the two facts the run needs: how
 * long it has, and the instant it dies.
 *
 * Exists as its own function because the ceiling was enforced and never
 * disclosed. On 2026-09-22 a review of `inventory_service#362` finished its
 * work at 22:11, then polled a backfill that needed ~75 minutes to converge
 * until the 60-minute kill; a completed review and merge was recorded as
 * `Review failed: timed out`. Nothing in its prompt named a number, so it had no
 * way to know the poll could not fit. Issue #41.
 *
 * The absolute deadline matters more than the duration: an agent tens of minutes
 * into a run cannot subtract elapsed time it never measured, but it can compare
 * a timestamp against the clock.
 */
export function reviewBudget(
  maxDurationMs: number,
  now: Date = new Date(),
): { minutes: number; deadlineIso: string } {
  return {
    minutes: Math.round(maxDurationMs / 60_000),
    deadlineIso: new Date(now.getTime() + maxDurationMs).toISOString(),
  };
}
