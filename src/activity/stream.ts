import { StringDecoder } from "node:string_decoder";
import type { StepSource } from "./session.js";
import type { TextPolicy } from "./text.js";

type Block = { type?: unknown; id?: unknown; name?: unknown; tool_use_id?: unknown; is_error?: unknown; content?: unknown };
type StreamEvent = { type: string; subtype?: unknown; result?: unknown; errors?: unknown; message?: { content?: unknown } };

/** The size of what a tool returned. Only the number is kept. */
function outputBytes(content: unknown): number {
  if (typeof content === "string") return Buffer.byteLength(content);
  if (!Array.isArray(content)) return 0;
  return content.reduce<number>((n, c: { text?: unknown }) => n + Buffer.byteLength(typeof c?.text === "string" ? c.text : JSON.stringify(c) ?? ""), 0);
}

/** The text parts of what a tool returned. */
const textOf = (content: unknown): string =>
  typeof content === "string" ? content : Array.isArray(content) ? content.flatMap((c: { text?: unknown }) => (typeof c?.text === "string" ? [c.text] : [])).join("\n") : "";

const firstText = (content: unknown): string =>
  typeof content === "string" ? content : Array.isArray(content) && typeof content[0]?.text === "string" ? content[0].text : "";

/** What `claude --print` writes to stdout for this result without streaming, so every reader of stdout sees what it always saw. */
function plainResult(e: StreamEvent, maxTurns: number): string {
  if (typeof e.result === "string") return `${e.result}\n`;
  if (e.subtype === "error_max_turns") return `Error: Reached max turns (${maxTurns})`;
  const errors = Array.isArray(e.errors) ? e.errors.filter((x): x is string => typeof x === "string") : [];
  return errors.length ? `Error: ${errors.join("; ")}` : "Execution error";
}

/**
 * Reads `claude --print --output-format stream-json`: each tool call becomes a step, and the output handed back is the
 * text the same session prints without streaming. A line that is not a stream event passes through unchanged.
 */
export class StreamOutput {
  private readonly decoder = new StringDecoder("utf8");
  private partial: string[] = [];
  private result: StreamEvent | undefined;
  constructor(private readonly steps: StepSource, private readonly maxTurns: number, private readonly text: TextPolicy) {}

  /** Takes a chunk of stdout; returns the text in it that is not part of the stream. */
  push(data: Buffer): string {
    return this.take(this.decoder.write(data));
  }

  /** The end of stdout: the session's final text. */
  end(): string {
    const rest = this.take(this.decoder.end()) + this.line(this.partial.join(""));
    this.partial = [];
    const r = this.result;
    this.result = undefined;
    return r ? rest + plainResult(r, this.maxTurns) : rest;
  }

  private take(text: string): string {
    const lines = text.split("\n");
    if (lines.length === 1) { this.partial.push(text); return ""; }
    lines[0] = this.partial.join("") + lines[0];
    this.partial = [lines.pop()!];
    return lines.map((l) => this.line(`${l}\n`)).join("");
  }

  private line(line: string): string {
    if (!line.startsWith("{")) return line;
    let e: StreamEvent;
    try { e = JSON.parse(line) as StreamEvent; } catch { return line; }
    if (typeof e.type !== "string") return line;
    if (e.type === "result") this.result = e;
    else if ((e.type === "assistant" || e.type === "user") && Array.isArray(e.message?.content)) for (const b of e.message.content as Block[]) this.block(b);
    return "";
  }

  private block(b: Block | null): void {
    if (b?.type === "tool_use" && typeof b.id === "string") this.steps.started(b.id, b.name);
    else if (b?.type === "tool_result" && typeof b.tool_use_id === "string") {
      const ok = b.is_error !== true;
      const tool = this.steps.toolOf(b.tool_use_id);
      // What a command printed, and why a tool failed. A file's content is never sent, nor what an outside tool server answered.
      const printed = tool === "Bash" || (!ok && tool !== undefined && tool !== "mcp" && tool !== "other");
      const code = tool !== "Bash" ? undefined : ok ? 0 : /^Exit code (\d{1,3})\b/.exec(firstText(b.content))?.[1];
      this.steps.finished(b.tool_use_id, { ok, bytes: outputBytes(b.content), ...(code !== undefined ? { exit: Number(code) } : {}) }, this.text(printed ? textOf(b.content) : undefined));
    }
  }
}
