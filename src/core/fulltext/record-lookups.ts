/**
 * The records an article's standing and abstract are read from, and where they are looked up: PubMed's esummary, the
 * adapters of the other databases, and the cache, where an earlier search, fetch or lookup left them. Each lookup
 * keeps what it finds for the next call.
 */

import { LRUCache } from "lru-cache";
import type { Cache } from "../cache.js";
import type { NcbiClient } from "../pubmed.js";
import { MINUTE_MS } from "../time.js";
import type { Article } from "../types.js";
import { doiSummaryKey, ownSummaryKey } from "./cache-keys.js";
import type { AdapterFor, RecordDatabase } from "./deps.js";

/** The adapters of the registry, loaded on first use so that importing this module stays cheap. */
export const defaultAdapter: AdapterFor = async (database) => (await import("../adapters/registry.js")).getAdapter(database);

/**
 * PubMed's esummary record of a PMID, or undefined when PubMed has none, kept under {@link ownSummaryKey} and not the
 * bare PMID, for the reason given there. Throws when the request fails.
 */
export async function esummaryOf(id: string, cache: Cache, client: NcbiClient): Promise<Article | undefined> {
  const found = (await client.esummary([id])).get(id);
  if (found) cache.setSummary(ownSummaryKey(id), found);
  return found;
}

/**
 * The record of a PMID, from PubMed's esummary, which carries its DOI and PMCID and the publication types and the
 * correction links the warning reads (see `standingNote`); kept for the next call as {@link esummaryOf} keeps
 * it. A failed lookup is no record: callers carry on without.
 */
export async function lookUpSummary(id: string, cache: Cache, client: NcbiClient): Promise<Article | undefined> {
  try {
    return await esummaryOf(id, cache, client);
  } catch {
    return undefined;
  }
}

/**
 * The record behind an id PubMed doesn't know, as its database's adapter has it: ChinaXiv's or RussiaRxiv's
 * for a ChinaRxiv id (`corpus`), Europe PMC's for any other. `fetch` answers from the adapter's memo of search
 * results and from the cache, where it stores each record under "<database>:<id>" ("europepmc:CBA:644599"),
 * before it asks the database for that exact id, so a record a search found costs no request. A Europe PMC
 * record is also kept under the bare id, so that the next call finds its DOI and abstract at once (these ids
 * are never PMIDs, whose summaries are kept apart: see {@link ownSummaryKey}). A ChinaRxiv record comes from
 * `fetchFull`, as complete as the API has it: its search endpoint cuts abstracts. A failed lookup is no
 * record: callers carry on without.
 */
export async function lookUpRecord(
  id: string,
  corpus: RecordDatabase | undefined,
  cache: Cache,
  adapterFor: AdapterFor,
): Promise<Article | undefined> {
  try {
    const adapter = await adapterFor(corpus ?? "europepmc");
    if (corpus) return (await adapter?.fetchFull?.([id], cache))?.[0];
    const found = (await adapter?.fetch([id], cache))?.[0];
    if (found) cache.setSummary(id, found);
    return found;
  } catch {
    return undefined;
  }
}

/**
 * Europe PMC's record of `id`, asked for again where {@link lookUpRecord} found none. That is the answer of the adapter's
 * `fetch` for a failed request too (it returns no record for a 503, a rate limit, a timeout or a dropped connection), so
 * the lookup goes through `find`, which throws for those. The record, kept as lookUpRecord keeps it; `null` when Europe PMC
 * answered that it has none; `undefined` when it couldn't say: the request failed, or there is no adapter, or none with `find`.
 */
export async function findRecord(id: string, cache: Cache, adapterFor: AdapterFor): Promise<Article | null | undefined> {
  try {
    const found = await (await adapterFor("europepmc"))?.find?.(id, cache);
    if (found) cache.setSummary(id, found);
    return found;
  } catch {
    return undefined;
  }
}

/** How long the answer "Europe PMC has no record of this DOI" is remembered, so that repeated calls don't repeat the search. */
const DOI_MISS_TTL_MS = 10 * MINUTE_MS;
/** The DOIs Europe PMC had no record of, per cache, in memory only: a miss is no record to keep for the next process. */
const doiMisses = new WeakMap<Cache, LRUCache<string, true>>();

/**
 * The record of a DOI, from Europe PMC (which holds PubMed's records too; see `RecordSource.fetchByDoi`), for the
 * standing of a text fetched by a DOI that no record confirms, and for the abstract of an id that has no other. Kept for
 * the next call under {@link doiSummaryKey}; that Europe PMC has none is remembered for {@link DOI_MISS_TTL_MS}. A failed
 * lookup is no record and is not remembered: callers carry on without. `null` is Europe PMC's answer that it has no record
 * (or the memory of it), `undefined` that it couldn't say: the request failed, or there is no adapter to ask.
 */
export async function lookUpByDoi(doi: string, cache: Cache, adapterFor: AdapterFor): Promise<Article | null | undefined> {
  const known = cache.getSummary(doiSummaryKey(doi));
  if (known) return known;
  let misses = doiMisses.get(cache);
  if (!misses) doiMisses.set(cache, (misses = new LRUCache({ max: 1000, ttl: DOI_MISS_TTL_MS })));
  if (misses.has(doi.toLowerCase())) return null;
  try {
    const adapter = await adapterFor("europepmc");
    if (!adapter?.fetchByDoi) return undefined;
    const found = (await adapter.fetchByDoi(doi)) ?? null;
    if (found) cache.setSummary(doiSummaryKey(doi), found);
    else misses.set(doi.toLowerCase(), true);
    return found;
  } catch {
    return undefined;
  }
}

/**
 * The first summary the cache holds for an id, in the order the lookups prefer: PubMed's under the bare PMID (search and
 * fetch keep them there), this call's own (see {@link ownSummaryKey}), then Europe PMC's adapter's ("europepmc:<id>").
 */
export function firstCachedRecord(cache: Cache, id: string): Article | null {
  return cache.getSummary(id) ?? cache.getSummary(ownSummaryKey(id)) ?? cache.getSummary(`europepmc:${id}`);
}

/**
 * Every record of an id, and of a DOI, that the cache holds, from an earlier search, fetch or lookup. PubMed searches and
 * fetches keep summaries under the bare PMID, with publication types and correction links; Europe PMC's adapter keeps its
 * records under "europepmc:<id>" (whole `core` records, with both) and the full-text code under the bare id (a record it
 * looked up) or {@link ownSummaryKey} (esummary's, with both and no MeSH, or the record of a DOI, see
 * {@link lookUpByDoi}). ChinaXiv and RussiaRxiv records carry neither, and are read where they are fetched. A call
 * with no id of a record's shape (`id` undefined) has none to read under it.
 */
export function cachedRecords(cache: Cache, id: string | undefined, doi?: string): Article[] {
  const keys = [...(id ? [id, `europepmc:${id}`, ownSummaryKey(id)] : []), ...(doi ? [doiSummaryKey(doi)] : [])];
  return keys.map((key) => cache.getSummary(key)).filter((r): r is Article => r !== null);
}
