/**
 * searchPubMed and fetchPubMed: PubMed's esearch → esummary → efetch pipeline with a cache in front of it. The client
 * that makes the calls, and the readers of what they return, are in ./ncbi/ (see client.ts).
 */

import type { Cache } from "./cache.js";
import { LRUBackend } from "./cache.js";
import { errors } from "./errors.js";
import { pageWindow } from "./adapters/paging.js";
import { NcbiClient, type NcbiConfig } from "./ncbi/client.js";
import { applyEfetch, type EfetchData } from "./ncbi/efetch.js";
import { classifyArticle, designPublicationTypes, filteredPageWarning, filterWarnings, noAnimalStudiesWarning } from "./grader.js";
import type { FetchInput, FetchOutput, GradedArticle, Article, SearchInput, SearchOutput, StudyType } from "./types.js";

export { NcbiClient, type NcbiConfig };

const ABSTRACTS_WARNING = "Some abstracts could not be fetched; those articles lack abstracts and MeSH headings.";

/**
 * The summaries of the PMIDs, cache-first (expired entries come back as misses) and else from esummary. `fetched` are the
 * PMIDs esummary was asked for. A PMID NCBI holds no record for has no summary.
 */
async function loadSummaries(pmids: string[], cache: Cache, client: NcbiClient): Promise<{ summaries: Map<string, Article>; fetched: string[] }> {
  const summaries = new Map<string, Article>();
  const fetched = pmids.filter((pmid) => {
    const cached = cache.getSummary(pmid);
    if (cached) {
      summaries.set(pmid, cached);
      return false;
    }
    return true;
  });
  if (fetched.length > 0) {
    for (const [pmid, article] of await client.esummary(fetched)) summaries.set(pmid, article);
  }
  return { summaries, fetched };
}

/**
 * efetch of the PMIDs, with each record's data handed to `use`. False when efetch failed: abstracts are best-effort, so
 * the caller degrades with a warning ({@link ABSTRACTS_WARNING}).
 */
async function efetchInto(client: NcbiClient, pmids: string[], use: (pmid: string, data: EfetchData) => void): Promise<boolean> {
  try {
    for (const [pmid, data] of await client.efetch(pmids)) use(pmid, data);
    return true;
  } catch {
    return false;
  }
}

/** The page number of a search, 1 when it names none; INVALID_INPUT for one that is not a whole number from 1. */
function pageNumber(input: SearchInput): number {
  if (input.page !== undefined && (!Number.isInteger(input.page) || input.page < 1)) {
    throw errors.invalidInput("page must be a whole number, 1 or more.");
  }
  return input.page ?? 1;
}

/**
 * The abstracts of the PMIDs, cache-first, and efetch for the missing ones and for every freshly fetched summary: only
 * efetch carries MeSH, and its links and publication types are the freshest. A summary is cached
 * only once efetch has succeeded for it; caching it earlier would keep its MeSH headings from
 * being loaded for SUMMARY_TTL_MS after a failed efetch. `failed` says that efetch did.
 */
async function loadAbstracts(
  pmids: string[],
  summaries: Map<string, Article>,
  freshSummaries: string[],
  cache: Cache,
  client: NcbiClient,
): Promise<{ abstracts: Map<string, string>; failed: boolean }> {
  const abstracts = new Map<string, string>();
  const needEfetch: string[] = [];
  for (const pmid of pmids) {
    const cached = cache.getAbstract(pmid);
    if (cached != null) abstracts.set(pmid, cached);
    if (cached == null || freshSummaries.includes(pmid)) needEfetch.push(pmid);
  }
  if (needEfetch.length === 0) return { abstracts, failed: false };
  const ok = await efetchInto(client, needEfetch, (pmid, data) => {
    if (data.abstract) {
      cache.setAbstract(pmid, data.abstract);
      abstracts.set(pmid, data.abstract);
    }
    const summary = summaries.get(pmid);
    if (!summary) return;
    applyEfetch(summary, data);
    cache.setSummary(pmid, summary);
  });
  return { abstracts, failed: !ok };
}

/** The records of a page as graded articles, in the page's order, less those the design filter drops; `seen` counts those it was applied to. */
function gradePage(
  pmids: string[],
  summaries: Map<string, Article>,
  abstracts: Map<string, string>,
  input: SearchInput,
): { articles: GradedArticle[]; seen: number } {
  const minTier = input.minDesignTier ?? 0;
  const typeFilter = input.studyTypes?.length ? new Set<StudyType>(input.studyTypes) : null;

  const articles: GradedArticle[] = [];
  let seen = 0;
  for (const pmid of pmids) {
    const summary = summaries.get(pmid);
    if (!summary) continue;
    const abstract = abstracts.get(pmid);
    const article: Article = abstract ? { ...summary, abstract } : summary;
    const graded = classifyArticle(article);
    seen++;
    if ((graded.designTier ?? 0) < minTier) continue;
    if (typeFilter && !typeFilter.has(graded.studyType)) continue;
    articles.push(graded);
  }
  return { articles, seen };
}

/**
 * Search PubMed and return results classified from their NLM metadata. Unlike `searchLiterature`'s, the
 * result names no `databases` and echoes no `filters`: it is always PubMed's.
 *
 * @param cache reused across calls to avoid re-fetching summaries/abstracts.
 * @param client injectable NCBI client; defaults to one configured from env.
 */
export async function searchPubMed(
  input: SearchInput,
  cache: Cache = new LRUBackend(),
  client: NcbiClient = new NcbiClient(),
): Promise<Omit<SearchOutput, "databases">> {
  // As in searchLiterature: what the filter leaves out is said whatever PubMed returns.
  const warnings = filterWarnings(input.studyTypes, input.minDesignTier);
  const page = pageNumber(input);
  const maxResults = pageWindow(input).size;
  if (designPublicationTypes(input.studyTypes, input.minDesignTier)?.length === 0) {
    return { articles: [], total: 0, query: input.query, page, maxResults, warnings };
  }
  const { count, pmids, more, warning } = await client.esearch(input);
  if (warning) warnings.push(warning);
  const nextPage = more ? { nextPage: page + 1 } : {};

  if (pmids.length === 0) {
    if (count === 0) warnings.push("No articles matched this query. Try broader terms or fewer field tags.");
    else if (!warning) warnings.push("No results returned.");
    return { articles: [], total: count, query: input.query, page, maxResults, ...nextPage, warnings };
  }

  const { summaries, fetched } = await loadSummaries(pmids, cache, client);
  const { abstracts, failed } = await loadAbstracts(pmids, summaries, fetched, cache, client);
  // Abstracts are best-effort: degrade with a warning.
  if (failed) warnings.push(ABSTRACTS_WARNING);

  const { articles, seen } = gradePage(pmids, summaries, abstracts, input);
  const cut = filteredPageWarning(articles.length, seen, more);
  if (cut) warnings.push(cut);
  const noAnimals = noAnimalStudiesWarning(input.studyTypes, input.minDesignTier, articles);
  if (noAnimals) warnings.push(noAnimals);

  return {
    articles,
    total: count,
    query: input.query,
    page,
    maxResults,
    ...nextPage,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

/**
 * Fetch full metadata + abstracts for one or more PMIDs.
 * Pure data tool — no grading, unlike `fetchLiterature`, which classifies what its adapters fetch with this.
 * The calling agent does its own analysis on the returned NcbiArticle objects.
 */
export async function fetchPubMed(
  input: FetchInput,
  cache: Cache = new LRUBackend(),
  client: NcbiClient = new NcbiClient(),
): Promise<Omit<FetchOutput, "articles"> & { articles: Article[] }> {
  const warnings: string[] = [];

  // Summaries first (cache-aware).
  const { summaries: allArticles, fetched: needSummary } = await loadSummaries(input.ids, cache, client);

  // Check which PMIDs we couldn't get summaries for.
  const missing = input.ids.filter((pmid) => !allArticles.has(pmid));

  // Abstracts (best-effort, cache-aware). efetch also runs for every freshly
  // fetched summary: only efetch carries MeSH, and its links and publication types are the freshest.
  // As in searchPubMed, a summary is cached only once efetch has succeeded for it.
  const pmidsWithSummary = [...allArticles.keys()];
  for (const pmid of pmidsWithSummary) {
    const article = allArticles.get(pmid)!;
    const cached = article.abstract ? null : cache.getAbstract(pmid);
    if (cached != null) article.abstract = cached;
  }
  const needEfetch = pmidsWithSummary.filter((pmid) => needSummary.includes(pmid) || cache.getAbstract(pmid) == null);

  if (needEfetch.length > 0) {
    const ok = await efetchInto(client, needEfetch, (pmid, data) => {
      if (data.abstract) cache.setAbstract(pmid, data.abstract);
      const article = allArticles.get(pmid);
      if (!article) return;
      applyEfetch(article, data);
      if (data.abstract) article.abstract = data.abstract;
      cache.setSummary(pmid, article);
    });
    if (!ok) warnings.push(ABSTRACTS_WARNING);
  }

  // Assemble in input order.
  const articles = input.ids.map((pmid) => allArticles.get(pmid)).filter((article): article is Article => article !== undefined);

  return {
    articles,
    missing,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}
