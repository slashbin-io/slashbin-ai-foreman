// The settings the Foreman is running on, kept by the one holder that both start and reload load
// through, so a plugin is told what was read, what the environment supplied and what was refused.
import { environmentSettings, loadWithSettings, type AgentConfig } from "./config.js";
import type { Settings } from "./settings-file.js";

export interface SettingsInUse {
  /** The last good load: overrides applied, defaults filled, no `settingsFile`. Real values, secrets included. */
  settings: Settings;
  /** Dotted paths the environment supplied, e.g. `paperclip.url`. */
  fromEnvironment: string[];
  /** Dotted paths read only at start; `settings` holds their startup values. */
  startupOnly: string[];
  /** ISO time of that load. */
  loadedAt: string;
  /** Why the newest settings were refused, and since when; null after a good load. */
  refused: { at: string; reason: string } | null;
}

const STARTUP_ONLY = ["logFormat", "logLevel", "issueCacheTtlMs", "issueSnapshotLimit", "plugins"] as const;

export class LoadedSettings {
  private held: Omit<SettingsInUse, "startupOnly" | "refused"> | null = null;
  private refused: SettingsInUse["refused"] = null;

  constructor(private readonly configPath?: string) {}

  /** `loadConfig`, remembering the result; a refusal is remembered, then thrown. */
  load(): AgentConfig {
    let loaded;
    try {
      loaded = loadWithSettings(this.configPath);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      if (this.refused?.reason !== reason) this.refused = { at: new Date().toISOString(), reason };
      throw err;
    }
    const { config, settings } = loaded;
    if (this.held) for (const key of STARTUP_ONLY) settings[key] = this.held.settings[key];
    this.held = { settings, fromEnvironment: environmentSettings(process.env), loadedAt: new Date().toISOString() };
    this.refused = null;
    return config;
  }

  /** A copy: changing it changes nothing. Throws before the first good load. */
  inUse(): SettingsInUse {
    if (!this.held) throw new Error("no settings have been loaded");
    return structuredClone({ ...this.held, startupOnly: [...STARTUP_ONLY], refused: this.refused });
  }
}
