/**
 * The PMIDs of a search, kept and extended as its pages are asked for. esearch serves a PMID list to the page, but PubMed's
 * orders are unstable (relevance) or not the one a date search wants (newest first publication), so pages are cut from a list
 * this builds, in blocks for relevance and from a pool of two date orders for `sort: "date"`.
 */

import { LRUCache } from "lru-cache";
import { firstPublished } from "../adapters/dates.js";
import { HOUR_MS } from "../time.js";
import type { Article } from "../types.js";
import { ESEARCH_LIMIT, type EsearchPlan, type EsearchResult } from "./esearch.js";
import type { UnknownTerms } from "./unknown-terms.js";

/**
 * How long a search's PMIDs are reused. PubMed's relevance ranking varies between
 * identical requests: five identical searches returned five different top-20 lists
 * (2026-10-20), so within this window the same search returns the same papers.
 */
export const DEFAULT_SEARCH_TTL_MS = HOUR_MS;
/** PMIDs a relevance search takes per esearch request, so that its pages are cut from one list (see DEFAULT_SEARCH_TTL_MS). */
const RELEVANCE_BLOCK = 500;
/**
 * The fewest PMIDs taken from each of PubMed's two date orders for `sort: "date"` (see
 * {@link PmidLists.newest}). The pool grows from it by doubling, so a walk through the pages pools
 * again only a few times.
 */
const DATE_POOL_MIN = 100;
/**
 * How many of the newest records a date pool of `pool` PMIDs per order is taken to hold: a quarter of
 * `pool`, half from 800 on. Compared with pools of 4,096 per order, pools of 200, 400, 800, 1,600 and
 * 3,200 held the right records to at least the 81st, 195th, 510th, 1,279th and 1,945th (semaglutide,
 * creatine supplementation, vitamin D supplementation, long covid, intermittent fasting; 2026-10-28).
 */
function finalDepth(pool: number): number {
  return Math.floor(pool / (pool >= 800 ? 2 : 4));
}
/** PMIDs the search lists may hold in all, so that a few long lists don't crowd out the rest. */
const SEARCHES_MAX_PMIDS = 200_000;
/** Publication dates kept for date pools: two full pools of 9,999 PMIDs, five times over. */
const PUBLISHED_MAX = 100_000;
/** PMIDs per esummary request, so that its GET URL stays short. */
const ESUMMARY_BATCH = 200;

/**
 * A search's PMIDs in order, which later pages extend. Pages up to `depth` are cut from it: for a date
 * search the first `depth` PMIDs are final; for a relevance one, `depth` is how far into PubMed's
 * order the list reaches, and `pmids` may be shorter, as it drops repeats.
 */
export interface PmidList {
  count: number;
  pmids: string[];
  depth: number;
  /** Words PubMed found in no record, when there are any (see {@link UnknownTerms}). */
  unknown?: UnknownTerms;
}

/** What the lists ask of the NCBI client that owns them. */
export interface ListSource {
  esearch(params: URLSearchParams): Promise<EsearchResult>;
  esummary(pmids: string[]): Promise<Map<string, Article>>;
  /** Keeps a summary that a date search fetched to rank its PMIDs, for the esummary of that PMID that follows. */
  pool(pmid: string, article: Article): void;
}

export class PmidLists {
  /** Null when `searchTtlMs` is 0: nothing is reused. */
  private readonly lists: LRUCache<string, PmidList> | null;
  /** The list extensions under way, by search: a call that finds one waits for it instead of extending the same list. */
  private readonly growing = new Map<string, Promise<PmidList>>();
  /**
   * {@link firstPublished} of the PMIDs date searches have summarized, kept as they arrive: a deep date
   * page that runs out of time leaves them for the next call, which summarizes only the rest.
   */
  private readonly published: LRUCache<string, number> | null;

  constructor(
    private readonly source: ListSource,
    searchTtlMs: number,
  ) {
    this.lists =
      searchTtlMs > 0
        ? new LRUCache({ maxSize: SEARCHES_MAX_PMIDS, sizeCalculation: (list: PmidList) => Math.max(1, list.pmids.length), ttl: searchTtlMs })
        : null;
    this.published = searchTtlMs > 0 ? new LRUCache({ max: PUBLISHED_MAX, ttl: searchTtlMs }) : null;
  }

  /** How many records a search matched, when an earlier page learned it. */
  knownCount(key: string): number | undefined {
    return this.lists?.get(key)?.count;
  }

  /** The PMIDs of a search up to `end`, for the page that starts at `offset`. */
  list(plan: EsearchPlan, offset: number, end: number): Promise<PmidList> {
    return this.extended(plan.key, end, (known) => (plan.byDate ? this.newest(plan.params, end, offset, known) : this.relevant(plan.params, end, known)));
  }

  /**
   * The search's list, extended by `grow` while it doesn't reach `end`. One extension runs at a time
   * per search: a concurrent call waits for it, then extends only if the list is still short.
   */
  private async extended(key: string, end: number, grow: (known?: PmidList) => Promise<PmidList>): Promise<PmidList> {
    const lists = this.lists;
    if (!lists) return grow();
    for (;;) {
      const known = lists.get(key);
      if (known && known.depth >= Math.min(end, known.count)) return known;
      const running = this.growing.get(key);
      if (!running) {
        const growth = grow(known)
          .then((list) => {
            lists.set(key, list);
            return list;
          })
          .finally(() => this.growing.delete(key));
        this.growing.set(key, growth);
        return growth;
      }
      await running.catch(() => undefined);
    }
  }

  /**
   * Relevance order up to `end`, rounded up to a whole block, extending `known`. PubMed's relevance
   * order differs between identical requests, so pages cut from separate requests would repeat and
   * skip records; a block extending a list keeps each PMID where it first appeared.
   */
  private async relevant(params: URLSearchParams, end: number, known?: PmidList): Promise<PmidList> {
    const from = known?.depth ?? 0;
    const to = Math.min(ESEARCH_LIMIT, Math.ceil(end / RELEVANCE_BLOCK) * RELEVANCE_BLOCK);
    const block = new URLSearchParams(params);
    if (from > 0) block.set("retstart", String(from));
    block.set("retmax", String(to - from));
    const { count, pmids, unknown } = await this.source.esearch(block);
    const have = known?.pmids ?? [];
    const seen = new Set(have);
    const found = known?.unknown ?? unknown;
    return {
      count,
      pmids: [...have, ...pmids.filter((pmid) => !seen.has(pmid))],
      depth: Math.min(count, to),
      ...(found ? { unknown: found } : {}),
    };
  }

  /**
   * PMIDs first published last ({@link firstPublished}), newest first. No esearch order is that one.
   * `sort=pub_date` orders by issue date: for "semaglutide" it led with issues of December 2026
   * published online in August to October, and records published online on 2026-10-20 weren't in its
   * first 12 (2026-10-22). Without a sort, esearch orders by date added to PubMed ("The default sort
   * order varies by database (for PubMed, it is most+recent)", NLM Data Guide,
   * https://dataguide.nlm.nih.gov/eutilities/utilities.html, checked 2026-10-22), which misses
   * records added long before their issue. So PMIDs of each order are pooled, enough for {@link finalDepth}
   * to reach `end` (100 at least), and sorted by first publication from esummary's dates. Checked against every record with a
   * publication date since 2026-10-01, the first 100 of each order held all 10 newest records for each
   * of five queries (semaglutide, creatine supplementation, vitamin D supplementation, intermittent
   * fasting, long covid), and the first 200 all 50 newest for the two queries with 50 in that range;
   * the first 10 of pub_date alone held 1 to 3 of the 10 newest (2026-10-22).
   */
  private async newest(params: URLSearchParams, end: number, offset: number, known?: PmidList): Promise<PmidList> {
    if (known && offset >= known.count) return known;
    let pool = DATE_POOL_MIN;
    while (finalDepth(pool) < end) pool *= 2;
    pool = Math.min(ESEARCH_LIMIT, pool);
    const [issued, added] = await this.bothDateOrders(params, pool);
    // A page past the end needs no ranking: summarizing the pool would only spend the call's time.
    if (offset >= issued.count) return known ?? { count: issued.count, pmids: [], depth: 0 };
    const candidates = [...new Set([...issued.pmids, ...added.pmids])];
    const { published, summaries } = await this.datesOf(candidates);
    // Stable: equal dates keep the issue order, then the date-added one.
    candidates.sort((a, b) => (published.get(b) ?? -1) - (published.get(a) ?? -1));
    // The PMIDs already final stay where earlier pages saw them, so a larger pool can't repeat one on a later page.
    const kept = known ? known.pmids.slice(0, known.depth) : [];
    const keptSet = new Set(kept);
    const pmids = [...kept, ...candidates.filter((pmid) => !keptSet.has(pmid))];
    for (const pmid of pmids.slice(offset, end)) {
      const summary = summaries.get(pmid);
      if (summary) this.source.pool(pmid, summary);
    }
    // Every record was pooled, or as many as esearch serves: the whole order is as good as it gets.
    // Otherwise a larger pool could still bring in newer records than all but the first finalDepth of this one.
    const whole = issued.count <= pool || pool === ESEARCH_LIMIT;
    const depth = whole ? pmids.length : Math.max(kept.length, finalDepth(pool));
    const notFound = known?.unknown ?? issued.unknown;
    return { count: issued.count, pmids, depth, ...(notFound ? { unknown: notFound } : {}) };
  }

  /** The first `pool` PMIDs of each of PubMed's two date orders: by issue date, then by date added, which is esearch's order without a sort. */
  private bothDateOrders(params: URLSearchParams, pool: number): Promise<[EsearchResult, EsearchResult]> {
    const byIssue = new URLSearchParams(params);
    byIssue.set("retmax", String(pool));
    byIssue.set("sort", "pub_date");
    const byAdded = new URLSearchParams(params);
    byAdded.set("retmax", String(pool));
    return Promise.all([this.source.esearch(byIssue), this.source.esearch(byAdded)]);
  }

  /**
   * When each of the PMIDs was first published, from the dates earlier searches kept or else from esummary (which
   * is asked for the rest in batches, and whose dates are kept), with the summaries esummary returned.
   */
  private async datesOf(pmids: string[]): Promise<{ published: Map<string, number>; summaries: Map<string, Article> }> {
    const published = new Map<string, number>();
    const summaries = new Map<string, Article>();
    const unknown: string[] = [];
    for (const pmid of pmids) {
      const date = this.published?.get(pmid);
      if (date === undefined) unknown.push(pmid);
      else published.set(pmid, date);
    }
    for (let i = 0; i < unknown.length; i += ESUMMARY_BATCH) {
      for (const [pmid, article] of await this.source.esummary(unknown.slice(i, i + ESUMMARY_BATCH))) {
        const date = firstPublished(article);
        summaries.set(pmid, article);
        published.set(pmid, date);
        this.published?.set(pmid, date);
      }
    }
    return { published, summaries };
  }
}
