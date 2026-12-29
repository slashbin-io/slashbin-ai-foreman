// Secret redaction: core, shared by the agent runner and any plugin that
// writes text somewhere a person reads it.

/** Replace every occurrence of each secret value with `[REDACTED:<NAME>]`. */
export function redactAll(text: string, secrets: ReadonlyArray<{ name: string; value: string }>): string {
  let out = text;
  for (const { name, value } of secrets) {
    if (out.includes(value)) out = out.split(value).join(`[REDACTED:${name}]`);
  }
  return out;
}

/**
 * Token shapes redacted from every text that leaves the Foreman, on top of the secret values the
 * Foreman knows. A session's closing message is the agent's own words, and an
 * agent that echoed a credential it read would otherwise publish it.
 */
const TOKEN_PATTERNS: ReadonlyArray<[RegExp, string]> = [
  [/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, "[REDACTED]"],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "[REDACTED]"],
  [/\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/g, "[REDACTED]"],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, "[REDACTED]"],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "[REDACTED]"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "[REDACTED]"],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{16,}/gi, "$1 [REDACTED]"],
  // scheme://user:password@host
  [/\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)[^\s@/]+@/gi, "$1[REDACTED]@"],
  // NAME_TOKEN=value, "apiKey": "value", password: value
  [
    /\b([A-Za-z0-9_-]*(?:token|secret|password|passwd|api[_-]?key|private[_-]?key|access[_-]?key|client[_-]?secret)[A-Za-z0-9_-]*)(["']?\s*[=:]\s*["']?)([^\s"'`,;)]{8,})/gi,
    "$1$2[REDACTED]",
  ],
];

/** `text` with known secrets and token-shaped strings replaced. */
export function redactText(text: string, secrets: ReadonlyArray<{ name: string; value: string }>): string {
  let out = redactAll(String(text), secrets);
  for (const [re, sub] of TOKEN_PATTERNS) out = out.replace(re, sub);
  return out;
}
