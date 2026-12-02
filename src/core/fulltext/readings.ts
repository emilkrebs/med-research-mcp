/** The texts being read in parts, which are kept in memory and not in the cache. */

import { LRUCache } from "lru-cache";
import type { Cache } from "../cache.js";
import { MINUTE_MS } from "../time.js";
import type { Extracted } from "./extract.js";
import { isCachedSource, type Source } from "./sources.js";

/**
 * How long a proxy or direct text is kept in memory after its last part was read. Each part must
 * come from the same text, and a later call can resolve the article differently: an Unpaywall
 * lookup that failed can answer, a publisher that answered can refuse. Such a text never enters
 * the {@link Cache}, which can outlive the session; this store dies with the process.
 */
const READING_TTL_MS = 30 * MINUTE_MS;
/**
 * The most characters of text kept in memory while read, per cache: about 20 MB, a hundred or more
 * articles. The hosted server shares one cache between its users, so a small store would let other
 * readings push one out before its last part.
 */
const READING_MAX_CHARS = 10_000_000;

/** A proxy, direct or ChinaRxiv text being read in parts. */
export interface Reading extends Extracted {
  source: Source;
  doi: string | undefined;
}

/**
 * The texts being read in parts, per cache: callers that share a cache share what it holds, and
 * keys name the source a text was fetched from (its DOI and the proxy, or its ChinaRxiv id), so a
 * text is only continued by a call that would fetch it from the same source, the same way.
 * Calls carry no reader's identity, so the latest reading of a source from its start is the one
 * continued: two callers reading the same article at once, one from a proxy or direct text and one
 * from an open-access copy, can get each other's parts.
 */
const readings = new WeakMap<Cache, LRUCache<string, Reading>>();

function readingsOf(cache: Cache): LRUCache<string, Reading> {
  let store = readings.get(cache);
  if (!store) {
    store = new LRUCache({
      maxSize: READING_MAX_CHARS,
      sizeCalculation: (r: Reading) => Math.max(1, r.fulltext.length),
      ttl: READING_TTL_MS,
      updateAgeOnGet: true,
    });
    readings.set(cache, store);
  }
  return store;
}

/**
 * The part asked for. A proxy, direct or ChinaRxiv text that goes on is kept for the next part, and any other text
 * replaces it: the next part comes from the text this one came from. It is kept under the source it was fetched
 * from, the DOI with the proxy or the ChinaRxiv id, so that a call for another source can't continue it.
 */
export class Readings {
  private readonly store: LRUCache<string, Reading>;

  constructor(
    cache: Cache,
    private readonly chinarxivId: string | undefined,
    private readonly proxyPrefix: string | undefined,
  ) {
    this.store = readingsOf(cache);
  }

  private keyOfDoi(doi: string): string {
    return `doi:${doi.toLowerCase()}\n${this.proxyPrefix ?? ""}`;
  }

  private keyOfChinarxiv(id: string): string {
    return `chinarxiv:${id}`;
  }

  /** The keys a text of this call could be kept under: its ChinaRxiv id's, and the DOI it resolves to. */
  private keys(doi: string | undefined): string[] {
    return [this.chinarxivId && this.keyOfChinarxiv(this.chinarxivId), doi && this.keyOfDoi(doi)].filter((k): k is string => Boolean(k));
  }

  /** The text being read that a later part of this call's article continues, if there is one. */
  current(doi: string | undefined): Reading | undefined {
    return this.keys(doi).map((key) => this.store.get(key)).find(Boolean);
  }

  /**
   * Called when a part of `reading` is served: drops what this call's article was kept as, and keeps `reading` for the
   * next part if it is not an open-access text and goes on (`truncated`). Its `doi` is the one the text belongs to.
   */
  served(doi: string | undefined, reading: Reading, truncated: boolean): void {
    for (const key of this.keys(doi)) this.store.delete(key);
    if (truncated && !isCachedSource(reading.source)) {
      const label = reading.doi;
      const key = reading.source === "chinarxiv" ? this.chinarxivId && this.keyOfChinarxiv(this.chinarxivId) : label && this.keyOfDoi(label);
      if (key) this.store.set(key, reading);
    }
  }
}
