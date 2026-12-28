// Security alerts as the dependency batch sees them: host-neutral types and pure functions. The host plugin reads the
// alerts (`CodeHost.fetchOpenSecurityAlerts`); what they are grouped into, and named by, is decided here.

/** One open critical/high Dependabot alert that has a patched version, as the alerts API reports it. */
export interface OpenSecurityAlertRow { package: string; manifest: string; severity: string; patched: string }

/** All alerts for one package in one manifest: what a session has to bump. */
export interface SecurityAlertGroup {
  package: string;
  manifest: string;
  severity: "critical" | "high";
  /** Distinct patched versions the alerts name, lowest first. The last is the floor that clears every alert. */
  patched: string[];
}

/** Compare dotted versions numerically, segment by segment. Non-numeric segments compare as 0: a tie-break, not semver. */
function compareVersions(a: string, b: string): number {
  const pa = a.split(/[.\-+]/).map((n) => parseInt(n, 10) || 0);
  const pb = b.split(/[.\-+]/).map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** Group alert rows by (manifest, package), sorted by manifest then package. Pure. */
export function groupSecurityAlerts(rows: readonly OpenSecurityAlertRow[]): SecurityAlertGroup[] {
  const groups = new Map<string, SecurityAlertGroup>();
  for (const r of rows) {
    const key = `${r.manifest}\u0000${r.package}`;
    const g = groups.get(key) ?? { package: r.package, manifest: r.manifest, severity: "high" as const, patched: [] };
    if (r.severity === "critical") g.severity = "critical";
    if (!g.patched.includes(r.patched)) g.patched.push(r.patched);
    groups.set(key, g);
  }
  for (const g of groups.values()) g.patched.sort(compareVersions);
  return [...groups.values()].sort((a, b) => a.manifest.localeCompare(b.manifest) || a.package.localeCompare(b.package));
}

/** The batch identity of one alert group: `manifest:package>=floor`. A new advisory raises the floor, so it is a new batch. */
export function alertRef(g: SecurityAlertGroup): string {
  return `${g.manifest}:${g.package}>=${g.patched[g.patched.length - 1]}`;
}

/** The groups no selected PR already fixes: a group is covered when a selected PR bumps its package. Pure. */
export function uncoveredAlertGroups(
  groups: readonly SecurityAlertGroup[],
  coveredPackages: ReadonlySet<string>,
): SecurityAlertGroup[] {
  return groups.filter((g) => !coveredPackages.has(g.package));
}
