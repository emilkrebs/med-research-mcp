/**
 * How a search is paged: the window of records a page asks each database for, and what an adapter that pages by cursor
 * (Europe PMC, ChinaRxiv) remembers of a query between its pages.
 */

import { LRUCache } from "lru-cache";
import { HOUR_MS } from "../time.js";

const DEFAULT_PAGE_SIZE = 10;
const MAX_RESULTS_CAP = 50;

/** The most records of one search reachable by paging, per database (PubMed itself serves 9,999). */
export const MAX_PAGED_RECORDS = 10_000;

/** What the warning of a search that is cut at a record limit, PubMed's own or {@link MAX_PAGED_RECORDS}, ends with: how to reach the rest. */
export const NARROW_TO_REACH_REST = "narrow the query (more specific terms, a dateRange or a studyTypes filter) to reach the rest.";

/** The records a search asks each database for: `size` of them, from position `offset` (0-based). */
export function pageWindow(input: { maxResults?: number; page?: number }): { offset: number; size: number } {
  const size = Math.floor(Math.min(Math.max(input.maxResults ?? DEFAULT_PAGE_SIZE, 1), MAX_RESULTS_CAP));
  return { offset: (Math.max(input.page ?? 1, 1) - 1) * size, size };
}

/** The queries whose cursors are remembered, per adapter. */
const CURSOR_MEMO_MAX = 500;
/** How long a query's cursors are remembered. */
const CURSOR_MEMO_TTL_MS = HOUR_MS;

/**
 * What earlier requests of one query learned. A cursor is not server state (Solr's `cursorMark` and ChinaRxiv's cursor are
 * base64 of where to read on), so a remembered one stays valid and a failed request leaves it in place.
 */
export interface QueryPaging {
  /** The cursor that opens each position the query has been read to: a record offset or a page index, as the adapter counts. */
  cursors: Map<number, string>;
  /** How many records the query matches, once a response has said. */
  total?: number;
}

/** The paging of the queries an adapter has searched, by the key it gives each query, so that a later page starts from a cursor and not from the first. */
export class CursorMemo {
  private readonly queries = new LRUCache<string, QueryPaging>({ max: CURSOR_MEMO_MAX, ttl: CURSOR_MEMO_TTL_MS });

  /** What is known of the query with this key (everything its cursors depend on: the query itself, a page size, a sort), empty the first time. */
  forQuery(key: string): QueryPaging {
    let paging = this.queries.get(key);
    if (!paging) this.queries.set(key, (paging = { cursors: new Map() }));
    return paging;
  }
}

/**
 * The memoized cursor at the greatest position up to `position`, with that position; undefined when none is above 0, so
 * that the adapter starts from the start of the query, as its API does (Europe PMC's `*`, ChinaRxiv's no cursor).
 */
export function nearestCursor(cursors: ReadonlyMap<number, string>, position: number): { position: number; cursor: string } | undefined {
  let best: { position: number; cursor: string } | undefined;
  for (const [at, cursor] of cursors) {
    if (at <= position && at > (best?.position ?? 0)) best = { position: at, cursor };
  }
  return best;
}
