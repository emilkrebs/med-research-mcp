/** Where the full-text code keeps what it stores in the cache: texts, the entries that point to them, and the summaries it looks up itself. */

import type { CachedSource } from "./sources.js";

/**
 * Where an open-access text is cached: under the source it was fetched from, and what it was fetched by, never under
 * the id (or the DOI) a caller asked with. A call settles that from the record of the id before it reads the cache, so
 * a caller can't have one article's text stored under another's id, and the DOI given with an id can't relabel it.
 * `ref` is a PMCID (as Europe PMC writes it, upper case) for "europepmc" and a DOI (which has no case) for "unpaywall".
 * The prefix keeps these keys apart from the id-only keys earlier versions wrote, which a persistent cache may still
 * hold, even for an id a caller made up: those entries are never read again, and expire.
 */
export function fulltextCacheKey(source: CachedSource, ref: string): string {
  return `source:${source}:${source === "unpaywall" ? ref.toLowerCase() : ref.toUpperCase()}`;
}

/**
 * Where an entry is kept that names the key a PMID's text is cached under, so that a text still cached can be served
 * while the PMID's record can't be read (a summary lasts 7 days, a text 30, and PubMed can be down). The call writes it
 * only for a source the PMID's own record gave, never for a DOI that was given and couldn't be confirmed, so it can
 * name only the PMID's own text. It is kept in the abstracts, as a string (that key), and not among the full texts: it
 * must outlast the summary, which the summaries don't, and it must not take a place from the texts, of which an
 * in-memory cache holds few, one per PMID read. Abstracts are only ever read under a PMID, so no id can name it.
 */
export const pointerKey = (pmid: string): string => `pointer:${pmid}`;

/**
 * Where the summary the full-text code got from esummary is kept. Not the bare PMID, which search and fetch keep
 * summaries under only after efetch has completed them (pubmed.ts: "a summary is cached only once efetch has
 * succeeded for it"): esummary's has the publication types and the correction links (the NcbiClient parses `pubtype` and
 * `references`) but not the MeSH headings, and under that key, next to an abstract cached by an earlier search, it
 * would keep literature_fetch from ever asking efetch for them.
 */
export const ownSummaryKey = (id: string): string => `fulltext:${id}`;

/** Where the record of a DOI is kept: next to the summaries the full-text code looks up itself, under the DOI, which has no case. */
export const doiSummaryKey = (doi: string): string => ownSummaryKey(`doi:${doi.toLowerCase()}`);
