/**
 * NCBI E-utilities client: esearch → esummary → efetch, through one rate limiter. What the responses hold is read by
 * esearch.ts, esummary.ts and efetch.ts; the PMID lists a search is paged from are kept by pmid-lists.ts.
 */

import { LRUCache } from "lru-cache";
import { MINUTE_MS } from "../time.js";
import { errors } from "../errors.js";
import { DEFAULT_TIMEOUT_MS, requestWithRetries } from "../request.js";
import type { Article, SearchInput } from "../types.js";
import { pageWindow } from "../adapters/paging.js";
import { contactEmail, envSetting, PROJECT_TOOL, USER_AGENT } from "../version.js";
import { type EfetchData, parseEfetch } from "./efetch.js";
import { CAP_WARNING, ESEARCH_LIMIT, pageWarning, parseEsearch, planEsearch, type EsearchPlan, type EsearchResult } from "./esearch.js";
import { parseEsummary } from "./esummary.js";
import { DEFAULT_SEARCH_TTL_MS, PmidLists } from "./pmid-lists.js";
import { RateLimiter } from "./rate-limiter.js";

const EUTILS_BASE = "https://eutils.ncbi.nlm.nih.gov/entrez/eutils";
/** How long a date search's summaries wait for the esummary of the PMIDs it returned. */
const POOLED_SUMMARY_TTL_MS = 10 * MINUTE_MS;
/** Most summaries a date search keeps pooled at once; the least recently used is dropped first. */
const POOLED_SUMMARIES_MAX = 500;
/** NCBI E-utilities' request rate per second with an API key, which is sent with every request. */
const EUTILS_RATE_WITH_API_KEY = 10;
/** NCBI E-utilities' request rate per second without an API key. */
const EUTILS_RATE_WITHOUT_API_KEY = 3;

export interface NcbiConfig {
  /**
   * Contact email — NCBI asks for one on every request. Defaults to $NCBI_EMAIL, then, with the
   * default `tool`, to PROJECT_CONTACT_EMAIL. A blank email sends none.
   */
  email?: string;
  /** API key raises the rate limit from 3 to 10 req/s. Defaults to $NCBI_API_KEY. */
  apiKey?: string;
  /**
   * Identifies the client to NCBI. Defaults to "med-research-mcp"; software built on this client
   * should send its own, with its own `email`.
   */
  tool?: string;
  /**
   * esearch count above which QUERY_TOO_BROAD is thrown. Unset by default: a broad query is served, with a
   * warning, so this only refuses for a caller that sets it (a service that wants no search over its own limit).
   */
  broadThreshold?: number;
  /** Per-request timeout in ms. Default 15000. */
  timeoutMs?: number;
  /** How long an identical search reuses its PMIDs, in ms. Default one hour; 0 disables. */
  searchTtlMs?: number;
}

/** The PMIDs of the page of a search asked for, how many records it matched, and whether a later page can hold some. */
interface EsearchPage {
  count: number;
  pmids: string[];
  more: boolean;
  warning?: string;
}

export class NcbiClient {
  private readonly email: string | undefined;
  private readonly apiKey: string | undefined;
  /** The `tool` name sent to NCBI; fetchFulltext gives it to its default UnpaywallClient. */
  readonly tool: string;
  private readonly broadThreshold: number | undefined;
  private readonly timeoutMs: number;
  private readonly limiter: RateLimiter;
  private readonly lists: PmidLists;
  /** Summaries of the PMIDs a date search returned, fetched to rank them, served once by esummary. */
  private readonly pooled = new LRUCache<string, Article>({ max: POOLED_SUMMARIES_MAX, ttl: POOLED_SUMMARY_TTL_MS });

  constructor(config: NcbiConfig = {}) {
    this.tool = config.tool ?? PROJECT_TOOL;
    // Only the default tool falls back to the developer contact: NCBI registers tool and email as a pair.
    this.email = contactEmail(config.email, ["NCBI_EMAIL"], this.tool);
    this.apiKey = config.apiKey ?? envSetting("NCBI_API_KEY");
    this.broadThreshold = config.broadThreshold;
    this.timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.limiter = new RateLimiter(this.apiKey ? EUTILS_RATE_WITH_API_KEY : EUTILS_RATE_WITHOUT_API_KEY);
    this.lists = new PmidLists(
      {
        esearch: (params) => this.runEsearch(params),
        esummary: (pmids) => this.esummary(pmids),
        pool: (pmid, article) => this.pooled.set(pmid, article),
      },
      config.searchTtlMs ?? DEFAULT_SEARCH_TTL_MS,
    );
  }

  private commonParams(params: URLSearchParams): URLSearchParams {
    params.set("tool", this.tool);
    if (this.email) params.set("email", this.email);
    if (this.apiKey) params.set("api_key", this.apiKey);
    return params;
  }

  /** The body of a successful response. */
  private async request(path: string, params: URLSearchParams): Promise<string> {
    const url = `${EUTILS_BASE}/${path}?${this.commonParams(params).toString()}`;
    return this.limiter.run((pace) =>
      requestWithRetries(url, { timeoutMs: this.timeoutMs, source: "PubMed", headers: { "User-Agent": USER_AGENT }, beforeAttempt: pace }),
    );
  }

  /**
   * Returns the PMIDs of the page asked for (`page`, `maxResults`), the total count, and whether
   * a later page can hold records. A studyTypes or minDesignTier filter narrows the query to the
   * publication types it can keep and away from those that give another design (see {@link planEsearch}), so the count is of
   * candidates for it.
   * With `sort: "date"`, the PMIDs are those first published last, newest first (see
   * PmidLists.newest). An identical search within `searchTtlMs` returns the same PMIDs, and
   * its later pages are cut from the same list. A search matching more than PubMed's first 9,999
   * records gets a warning from the page that reaches the 9,999th on, and no PMIDs past it. One matching
   * more than BROAD_WARNING_THRESHOLD (esearch.ts) gets, on the pages before that, a warning that names its
   * count; it is never refused, unless the client has a `broadThreshold`. A word
   * that no record contains gets one on every page (see UnknownTerms), as esearch leaves such a
   * word out of a plain query without saying so in the records it returns; a phrase of the design filter that
   * esearch has no phrase for, one it asks for or one it leaves out, is not reported, as the caller didn't type it (see
   * withoutPhrases).
   */
  async esearch(input: SearchInput): Promise<EsearchPage> {
    const { offset, size } = pageWindow(input);
    const plan = planEsearch(input);
    if (!plan) return { count: 0, pmids: [], more: false };
    if (offset >= ESEARCH_LIMIT) return this.pastTheLimit(plan);
    const end = Math.min(offset + size, ESEARCH_LIMIT);
    const list = await this.lists.list(plan, offset, end);
    const warning = pageWarning(list, { offset, size }, plan, input.query);
    return {
      count: list.count,
      pmids: list.pmids.slice(offset, end),
      more: list.count > end && end < ESEARCH_LIMIT,
      ...(warning ? { warning } : {}),
    };
  }

  /** The page of a search that starts past the 9,999th record PubMed serves: no PMIDs, and a warning when the search goes on. */
  private async pastTheLimit(plan: EsearchPlan): Promise<EsearchPage> {
    const count = this.lists.knownCount(plan.key) ?? (await this.runEsearch(new URLSearchParams([...plan.params, ["retmax", "0"]]))).count;
    // A search smaller than the limit isn't capped: the page is simply past its end.
    return { count, pmids: [], more: false, ...(count > ESEARCH_LIMIT ? { warning: CAP_WARNING } : {}) };
  }

  private async runEsearch(params: URLSearchParams): Promise<EsearchResult> {
    const result = parseEsearch(await this.request("esearch.fcgi", params));
    if (this.broadThreshold !== undefined && result.count > this.broadThreshold) {
      throw errors.queryTooBroad(result.count);
    }
    return result;
  }

  /** Fetches article metadata (no abstract). Preserves nothing about order. */
  async esummary(pmids: string[]): Promise<Map<string, Article>> {
    const out = new Map<string, Article>();
    // A date search has just fetched the summaries of the PMIDs it returned.
    const missing = pmids.filter((pmid) => {
      const pooled = this.pooled.get(pmid);
      if (!pooled) return true;
      this.pooled.delete(pmid);
      out.set(pmid, pooled);
      return false;
    });
    if (missing.length === 0) return out;

    const params = new URLSearchParams({
      db: "pubmed",
      id: missing.join(","),
      retmode: "json",
    });
    const body = await this.request("esummary.fcgi", params);
    for (const [pmid, article] of parseEsummary(body, missing)) out.set(pmid, article);
    return out;
  }

  /** Fetches abstract text, publication types, MeSH headings, correction links and trial registrations via efetch XML. Keyed by PMID. */
  async efetch(pmids: string[]): Promise<Map<string, EfetchData>> {
    const out = new Map<string, EfetchData>();
    if (pmids.length === 0) return out;

    const params = new URLSearchParams({
      db: "pubmed",
      id: pmids.join(","),
      retmode: "xml",
      rettype: "abstract",
    });
    return this.parseEfetch(await this.request("efetch.fcgi", params));
  }

  /** Exposed for testing: parse an efetch XML string. */
  parseEfetch(xml: string): Map<string, EfetchData> {
    return parseEfetch(xml);
  }
}
