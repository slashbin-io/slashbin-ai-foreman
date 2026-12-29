// The pictures in a QA report: which of a run's screenshots to show, and how they read on the PR. Pure.
// QA's screenshots live on the Foreman's disk for a week; without this the report only counted them
// ("Shots: 72") and nobody could look at what QA saw. Publishing them is the code host's job
// (CodeHost.publishQaPictures); choosing and rendering is here.
import type { QaManifest } from "./qa-report.js";

/** A run takes up to 84 screenshots (about 16 MB): the report shows this many, one per page. */
export const QA_PICTURE_CAP = 8;
/** How long published pictures are kept. */
export const QA_PICTURE_DAYS = 30;

export type QaShot = NonNullable<QaManifest["shots"]>[number];
/** What the publish edge answers: each published file's image URL. */
export type PublishedPictures = ReadonlyMap<string, string>;

const VIEWPORTS = ["laptop", "desktop", "ipad", "phone"];
const viewportRank = (s: QaShot): number => {
  const i = VIEWPORTS.indexOf(s.viewport?.name ?? "");
  return i === -1 ? VIEWPORTS.length : i;
};

/** What QA flagged on the shot, by criterion; empty when it found nothing. */
const flags = (s: QaShot): string[] =>
  [...new Set([...(s.review?.regressions ?? []), ...(s.review?.defects ?? []), ...(s.review?.broken ? ["broken page"] : [])])];

/** A plain PNG name inside the run's folder: never a path, so a manifest cannot name another file. */
const safeName = (f: string | undefined): f is string => !!f && /^[\w.-]+\.png$/i.test(f) && !f.startsWith(".");

/**
 * The shots to show: one per page (the flagged one, else the widest viewport), pages with a flagged shot first,
 * then pages the PR changed itself, then pages it reached only through the shared layout.
 */
export function pickPictures(m: Pick<QaManifest, "shots" | "pages">, cap = QA_PICTURE_CAP): QaShot[] {
  const layout = new Set((m.pages ?? []).filter((p) => p.layout).map((p) => p.route));
  const rank = (s: QaShot): number => (flags(s).length ? 0 : layout.has(s.route ?? "") ? 2 : 1);
  const best = new Map<string, QaShot>();
  for (const s of m.shots ?? []) {
    if (!safeName(s.file)) continue;
    const key = s.route ?? s.file;
    const held = best.get(key);
    if (!held || rank(s) < rank(held) || (rank(s) === rank(held) && viewportRank(s) < viewportRank(held))) best.set(key, s);
  }
  // Array.sort is stable: within a rank, QA's own page order stands.
  return [...best.values()].sort((a, b) => rank(a) - rank(b)).slice(0, cap);
}

const oneLine = (s: string, max = 240): string => {
  const flat = s.replace(/\s+/g, " ").trim();
  return (flat.length > max ? `${flat.slice(0, max - 1)}…` : flat).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
};

/** The report's `### Pictures` lines. None when the run took no shots or did not try to publish (`published` undefined). */
export function picturesSection(m: QaManifest, picked: readonly QaShot[], published: PublishedPictures | null | undefined): string[] {
  const total = (m.shots ?? []).length;
  if (total === 0 || published === undefined) return [];
  const shown = picked.filter((s) => s.file && published?.has(s.file));
  if (!published || shown.length === 0) return ["", "### Pictures", "The pictures could not be published for this run. The verdict above does not depend on them."];
  const out = ["", "### Pictures", `${shown.length} of ${total} screenshots, one per page, flagged pages first. Taken against a throwaway database. Kept for ${QA_PICTURE_DAYS} days.`];
  for (const s of shown) {
    const f = flags(s);
    const label = `${oneLine(s.route ?? s.file!, 120)} (${oneLine(s.viewport?.name ?? "?", 20)})`;
    out.push("", `<b>${label}</b>${f.length ? ` flagged: ${oneLine(f.join(", "))}.` : ""}${s.review?.comparison ? ` Compared with before: ${oneLine(s.review.comparison)}` : ""}`,
      "", `<img width="640" alt="${label.replace(/"/g, "&quot;")}" src="${published.get(s.file!)}">`);
  }
  return out;
}
