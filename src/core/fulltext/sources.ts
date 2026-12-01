/** Where a full text can come from, what each source's text may be done with, and why a source gave none. */

import type { FulltextSource } from "../types.js";

/** A source a text was fetched from. A result without a text has the source "none", which is none of these. */
export type Source = Exclude<FulltextSource, "none">;

/** The sources fetched from a URL: all but ChinaRxiv, whose API is asked through its adapter. */
export type UrlSource = Exclude<Source, "chinarxiv">;

/** The sources whose texts are cached, each fetched by one thing: Europe PMC's API by PMCID, Unpaywall's copies by DOI. */
export type CachedSource = Extract<Source, "europepmc" | "unpaywall">;

/** Sources whose texts are open access, and so may be cached. */
const OPEN_ACCESS_SOURCES: ReadonlySet<string> = new Set(["europepmc", "unpaywall"]);

/** Whether `source`'s texts are open access, and so may be cached. */
export const isCachedSource = (source: string): source is CachedSource => OPEN_ACCESS_SOURCES.has(source);

/**
 * Whether the text of `source` is fetched by the article's DOI (Unpaywall's copies, the institutional proxy, doi.org), and
 * so is the DOI's article's and not necessarily the id's. Europe PMC's text is fetched by the id's PMCID and ChinaRxiv's by
 * its own id; a result with no source (the abstract) is neither.
 */
export const isDoiRoute = (source: Source | undefined): boolean => source === "unpaywall" || source === "proxy" || source === "direct";

/** Why a location yielded no full text, for the fallback warning. */
export interface Miss {
  source: Source;
  kind: "status" | "refused" | "unreachable" | "abstract-only" | "no-text";
  /** HTTP status, and the host that answered it, for `kind: "status"`. */
  status?: number;
  host?: string;
}
