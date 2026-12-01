/**
 * Base class for the REST/HTML adapters (everything except PubMed, which reuses
 * the existing NcbiClient pipeline).
 *
 * These databases return full metadata straight from their search endpoint, so
 * an adapter's `search` parses complete `NcbiArticle`s and stashes them in a
 * small per-instance memo. Because the registry holds one long-lived adapter
 * instance per database, the subsequent `fetch(ids)` in the dispatch layer is a
 * memo hit — no second network round-trip. `fetch` also writes through to the
 * shared {@link Cache} under a database-scoped key ("{id}:{articleId}"), and
 * falls back to a best-effort single-record fetch when neither memo nor cache
 * has the id (e.g. a standalone `literature_fetch` in a cold process).
 */

import type { Cache } from "../cache.js";
import type { Article, SearchInput } from "../types.js";
import { defaultHttp, type AdapterHttp } from "./http.js";
import type { DatabaseAdapter } from "./types.js";

/** Bound on the per-instance memo so a long-running process can't grow it without limit. */
const MEMO_CAP = 1000;

export abstract class RestAdapter implements DatabaseAdapter {
  abstract readonly id: string;
  abstract readonly name: string;

  /** id → article, populated by `search` and read by `fetch` within a process. */
  private readonly memo = new Map<string, Article>();

  constructor(protected readonly http: AdapterHttp = defaultHttp()) {}

  abstract search(input: SearchInput): Promise<{ count: number; ids: string[] }>;

  /**
   * Fetch a single record by id when it's in neither the memo nor the cache.
   * Best-effort: return null when the database can't be queried by id alone.
   */
  protected abstract fetchOne(id: string): Promise<Article | null>;

  /** Database-scoped cache key. */
  protected cacheKey(id: string): string {
    return `${this.id}:${id}`;
  }

  /** Record parsed articles for later `fetch` calls in the same process. */
  protected remember(articles: Article[]): void {
    if (this.memo.size + articles.length > MEMO_CAP) this.memo.clear();
    for (const article of articles) this.memo.set(article.id, article);
  }

  /**
   * Whether a record may be written to the shared cache, where it stays for days. A record that holds a stand-in for a
   * value the database could not be asked for at the time (see chinarxiv.ts) is not: the next read asks again.
   */
  protected cacheable(_article: Article): boolean {
    return true;
  }

  /** {@link fetchOne}, with a request that fails counted as no record: for a caller that serves what it can get. */
  protected async tryFetchOne(id: string): Promise<Article | undefined> {
    try {
      return (await this.fetchOne(id)) ?? undefined;
    } catch {
      return undefined;
    }
  }

  /** Write a record through to the shared cache under `key`, unless it may not be kept there (see {@link cacheable}). */
  protected store(cache: Cache, key: string, article: Article): void {
    if (this.cacheable(article)) cache.setSummary(key, article);
  }

  /** Memo or cache hit for an id, without touching the network. */
  protected cached(id: string, cache: Cache): Article | undefined {
    return this.memo.get(id) ?? cache.getSummary(this.cacheKey(id)) ?? undefined;
  }

  /**
   * The record of one id, from the memo, the cache or a request for that id alone: null when the database answers that
   * it has none. Unlike {@link fetch}, which counts a failed request as no record, a failure throws, so that a caller can
   * tell an id the database has no record of from an outage.
   */
  async find(id: string, cache: Cache): Promise<Article | null> {
    const article = this.cached(id, cache) ?? (await this.fetchOne(id));
    if (article) this.store(cache, this.cacheKey(id), article);
    return article ?? null;
  }

  async fetch(ids: string[], cache: Cache): Promise<Article[]> {
    const out: Article[] = [];
    for (const id of ids) {
      const article = this.cached(id, cache) ?? (await this.tryFetchOne(id));
      if (!article) continue;
      this.store(cache, this.cacheKey(id), article);
      out.push(article);
    }
    return out;
  }
}
