/**
 * Multi-database dispatch layer.
 *
 * `searchLiterature` fans a query out to one or more {@link DatabaseAdapter}s,
 * classifies every result's design from its metadata, merges the lists,
 * de-duplicates by DOI or PMID (keeping the better-classified copy, with any retraction
 * or link to a newer version found on another copy), filters, and sorts by design tier, or with `sort: "date"`
 * newest first. `fetchLiterature` fetches specific ids from one database and classifies them the same way.
 *
 * A page is merged, de-duplicated and sorted on its own, not with the pages before it.
 *
 * Databases without NLM publication types (ChinaXiv, RussiaRxiv) always come
 * back `unknown`: the calling model reads the design from the abstract. A design
 * filter (studyTypes, minDesignTier) is passed down to the databases that have
 * the metadata, which narrow their queries to the publication types it can keep (for `unknown`
 * and the trial designs below the RCT, also away from the types that give another design),
 * and skips the others, which it would empty. What the classifier still drops from a page is
 * counted by `total` and `nextPage`, and a warning says how many it kept.
 *
 * Input a caller can correct (an unknown database or an empty list of them, an empty query or one with no search term,
 * a bad page, a date that doesn't exist, a language that is no ISO 639-1 code) raises INVALID_INPUT rather than returning
 * an empty result. A language that is one, but that a database searched doesn't filter by, is a warning.
 *
 * A page-1 search of 2 to 5 plain words that every database answers with nothing is probed: the query
 * is searched again without each word, for the count only, so that the warning can name the word that
 * blocks it (see {@link probeZeroResult}). Models otherwise drop words one tool call at a time. A database that matches
 * English text only (ChinaXiv, RussiaRxiv: see {@link DatabaseAdapter.englishOnly}) is not probed for a query in a CJK or
 * Cyrillic script: it is told to query that database in English instead, whatever the number of words.
 *
 * An adapter's `warnings` about how it read the query (Europe PMC: each field tag it removed) become entries of the result's
 * `warnings` as they are, on every page. A search of PubMed and Europe PMC, both answering, compares their totals and warns when
 * Europe PMC's is far above PubMed's and the query has an unquoted name with a hyphen (see {@link inflatedTotalWarning}).
 */

import { adaptersFor, getAdapter, unknownDatabase, type DatabaseAdapter } from "./adapters/registry.js";
import { firstPublished } from "./adapters/dates.js";
import { normalizeLanguage } from "./adapters/language.js";
import { MAX_PAGED_RECORDS, pageWindow } from "./adapters/paging.js";
import { LRUBackend, type Cache } from "./cache.js";
import { errors } from "./errors.js";
import { classifyArticle, designPublicationTypes, filteredPageWarning, filterWarnings, keepsDesign, noAnimalStudiesWarning, rankKey } from "./grader.js";
import { capAbstract } from "./search/abstract.js";
import { dedupeRecords } from "./search/dedupe.js";
import { probeWords, probeZeroResult } from "./search/probe.js";
import { validateSearch } from "./search/validate.js";
import {
  describeProbes,
  englishOnlyFor,
  inflatedTotalWarning,
  languageWarnings,
  pastLastPageWarning,
  presentWarnings,
  searchFailedWarning,
  sharedEmptyWarnings,
  skippedWarning,
  zeroResultWarning,
  type EmptyReport,
} from "./search/warnings.js";
import type {
  Article,
  FetchOutput,
  GradedArticle,
  LiteratureFetchInput,
  SearchFilters,
  SearchInput,
  SearchOutput,
} from "./types.js";

export { resetProbeAllowance } from "./search/probe.js";

/** The filters a caller gave, for the result to echo; undefined when there are none (an empty dateRange or studyTypes is none). */
function suppliedFilters(input: SearchInput): SearchFilters | undefined {
  const { from, to } = input.dateRange ?? {};
  const filters: SearchFilters = {
    ...(from || to ? { dateRange: { ...(from ? { from } : {}), ...(to ? { to } : {}) } } : {}),
    ...(input.studyTypes?.length ? { studyTypes: input.studyTypes } : {}),
    ...(input.minDesignTier !== undefined ? { minDesignTier: input.minDesignTier } : {}),
  };
  return Object.keys(filters).length > 0 ? filters : undefined;
}

/** The databases to search: `adapters`, or those `input.database` names. Throws INVALID_INPUT for an empty list of them. */
function selectAdapters(input: SearchInput, adapters: DatabaseAdapter[] | undefined): DatabaseAdapter[] {
  const selected = adapters ?? adaptersFor(input.database);
  if (selected.length === 0) {
    throw errors.invalidInput(
      "No database to search: adapters is an empty list. Pass at least one adapter, or leave it out to search the databases input.database names.",
    );
  }
  return selected;
}

/** The input as adapters and probes read it: with the language as validated (trimmed, in lower case), and none when blank. */
function withNormalizedLanguage(input: SearchInput): SearchInput {
  const language = normalizeLanguage(input.language);
  const { language: _given, ...withoutLanguage } = input;
  return language ? { ...withoutLanguage, language } : withoutLanguage;
}

/**
 * Those of `selected` that a search has a use for, with a warning for those it leaves out: a design filter keeps only
 * records with design metadata. None when the filter keeps nothing metadata can produce.
 */
function databasesToSearch(input: SearchInput, selected: DatabaseAdapter[], warnings: string[]): DatabaseAdapter[] {
  // A design filter keeps only records carrying one of these publication types (null: no such filter).
  const designTypes = designPublicationTypes(input.studyTypes, input.minDesignTier);
  if (designTypes?.length === 0) return [];
  const searched = designTypes ? selected.filter((a) => a.designMetadata !== false) : selected;
  const skipped = selected.filter((a) => !searched.includes(a));
  if (skipped.length > 0) warnings.push(skippedWarning(skipped));
  return searched;
}

/** What one database answered: its total, the records of the page, and its own explanation of an empty result. */
interface AdapterResult {
  adapter: DatabaseAdapter;
  count: number;
  articles: Article[];
  reported: EmptyReport | undefined;
  failed: boolean;
}

/**
 * Search the databases side by side and fetch the page of each. One adapter failing must not sink the others — it
 * degrades to a warning, and its error is kept in `failures`, in the order they came. `more` says that a database has a
 * page after this one.
 */
async function searchEach(
  searched: DatabaseAdapter[],
  asked: SearchInput,
  cache: Cache,
  { offset, size }: { offset: number; size: number },
  warnings: string[],
): Promise<{ results: AdapterResult[]; failures: unknown[]; more: boolean }> {
  const failures: unknown[] = [];
  let more = false;
  const results = await Promise.all(
    searched.map(async (adapter): Promise<AdapterResult> => {
      try {
        const { count, ids, warning, warnings: queryWarnings, emptyReason, more: served } = await adapter.search(asked);
        // A warning with a reason is held back, to be shared with the databases that give the same one.
        const reported = warning && emptyReason ? { reason: emptyReason, warning } : undefined;
        if (warning && !reported) warnings.push(warning);
        warnings.push(...(queryWarnings ?? []));
        if (served ?? count > offset + size) more = true;
        const articles = await adapter.fetch(ids.slice(0, size), cache, (w) => warnings.push(`${adapter.name}: ${w}`));
        return { adapter, count, articles, reported, failed: false };
      } catch (err) {
        failures.push(err);
        warnings.push(searchFailedWarning(adapter, err));
        return { adapter, count: 0, articles: [], reported: undefined, failed: true };
      }
    }),
  );
  return { results, failures, more };
}

/**
 * What the probes of a zero-result query say (see {@link probeZeroResult}); undefined when the query is not one to
 * probe, or they had nothing to say.
 */
async function probeQuery(input: SearchInput, asked: SearchInput, probeable: DatabaseAdapter[]): Promise<string | undefined> {
  const words = probeWords(input.query);
  return words ? describeProbes(words, await probeZeroResult(asked, probeable, words), input) : undefined;
}

/**
 * The records of every database, graded, de-duplicated and kept by the design filter, and how many there were before
 * the filter.
 */
function gradeAndFilter(results: AdapterResult[], input: SearchInput): { kept: GradedArticle[]; fetched: number } {
  const graded: GradedArticle[] = [];
  for (const { articles } of results) {
    for (const article of articles) {
      // MeSH feeds the classification; search results leave it to literature_fetch to stay compact.
      const { meshHeadings: _mesh, ...g } = classifyArticle(article);
      graded.push(g);
    }
  }

  // Filter after de-duplicating: a retracted copy (tier 0) that the filter would
  // drop must first pass its flag on to the copy that is kept.
  const deduped = dedupeRecords(graded);
  return { kept: deduped.filter(keepsDesign(input.studyTypes, input.minDesignTier)), fetched: deduped.length };
}

/**
 * Sort in place, by first publication date or by design tier, best first. Stable sorts: equal items keep their
 * database's order, databases in the order requested.
 */
function sortArticles(articles: GradedArticle[], sort: SearchInput["sort"]): void {
  if (sort === "date") {
    const published = new Map(articles.map((a) => [a, firstPublished(a)]));
    articles.sort((a, b) => published.get(b)! - published.get(a)!);
  } else {
    articles.sort((a, b) => rankKey(b) - rankKey(a));
  }
}

/**
 * Search one or more databases and return classified, merged, de-duplicated results,
 * sorted by design tier, or with `sort: "date"` by first publication date, newest first.
 * Throws INVALID_INPUT for an unknown database or an empty list of them, an empty query (or one with no search term), a bad
 * page, an invalid date or a language that is no ISO 639-1 code, and the first database's error when every database searched
 * failed.
 *
 * @param cache reused across calls; scoped per-database inside each adapter.
 * @param adapters explicit adapter list; defaults to those named in `input.database`.
 */
export async function searchLiterature(
  input: SearchInput,
  cache: Cache = new LRUBackend(),
  adapters?: DatabaseAdapter[],
): Promise<SearchOutput> {
  validateSearch(input);
  const selected = selectAdapters(input, adapters);
  const asked = withNormalizedLanguage(input);
  const warnings = filterWarnings(input.studyTypes, input.minDesignTier);
  const page = input.page ?? 1;
  const { offset, size } = pageWindow(input);
  const filters = suppliedFilters(input);
  // Nothing is searched on these early returns, so no database is listed.
  const nothingSearched = (): SearchOutput => ({
    articles: [],
    total: 0,
    query: input.query,
    databases: [],
    ...(filters ? { filters } : {}),
    page,
    maxResults: size,
    warnings,
  });
  const searched = databasesToSearch(input, selected, warnings);
  if (searched.length === 0) return nothingSearched();
  // A query in another script finds nothing in a database that matches English text only, however many words it has: say
  // so on every page, and keep such a database out of the zero-result probes and of the explanations that blame the words.
  const inEnglish = englishOnlyFor(input.query, searched);
  warnings.push(...languageWarnings(asked.language, searched, inEnglish));

  const { results, failures, more } = await searchEach(searched, asked, cache, { offset, size }, warnings);
  // When nothing was searched successfully, an empty result would read as "no studies exist".
  // Raise the error instead, with its code (RATE_LIMIT, NETWORK_ERROR, … and QUERY_TOO_BROAD, from a PubMed client with a
  // `broadThreshold`) and retry hint.
  if (failures.length === searched.length) throw failures[0];
  const hasNextPage = more && offset + size < MAX_PAGED_RECORDS;

  const total = results.reduce((sum, { count }) => sum + count, 0);
  // Nothing found anywhere, on the first page, for a query of a few plain words: ask which word blocks it. What the probes
  // say stands in for the warnings that say less (the databases' own empty reasons below, and the generic one further down).
  const zero = total === 0 && failures.length === 0;
  const probeable = searched.filter((adapter) => !inEnglish.includes(adapter));
  const probeWarning = zero && page === 1 && probeable.length > 0 ? await probeQuery(input, asked, probeable) : undefined;
  if (!probeWarning) warnings.push(...sharedEmptyWarnings(results, inEnglish));

  const { kept: merged, fetched } = gradeAndFilter(results, input);
  const pastLastPage = page > 1 && total > 0 && results.every(({ count }) => count <= offset);
  warnings.push(
    ...presentWarnings(
      // The databases count what this filter drops (total, nextPage): say so, as the page can come back short.
      filteredPageWarning(merged.length, fetched, hasNextPage),
      noAnimalStudiesWarning(input.studyTypes, input.minDesignTier, merged),
      inflatedTotalWarning(input.query, results),
      // A bare 0 reads as "no evidence exists". A failure explains a zero itself, and so does a design filter
      // (studyTypes, minDesignTier) with the warnings above; a date range does not, and a zero under one was read
      // as the range being ignored. A zero that the language warning explains in every database searched gets none of these:
      // their advice (a synonym, fewer words) would send the caller the wrong way.
      zero && inEnglish.length < searched.length ? zeroResultWarning(input, probeWarning, searched.length) : undefined,
      // Failed databases count 0: the page is past the end of those that answered.
      pastLastPage ? pastLastPageWarning(page, failures.length > 0) : undefined,
    ),
  );
  sortArticles(merged, input.sort);

  // Last: de-duplication and the sort read the whole abstracts, and the sort keys by article.
  const { abstractMaxChars } = input;
  return {
    articles: abstractMaxChars === undefined ? merged : merged.map((a) => capAbstract(a, abstractMaxChars)),
    total,
    // A database that failed is left out: its 0 would read as a count.
    ...(searched.length > 1
      ? { totalByDatabase: Object.fromEntries(results.filter((r) => !r.failed).map((r) => [r.adapter.id, r.count])) }
      : {}),
    query: input.query,
    databases: searched.map((a) => a.id),
    ...(filters ? { filters } : {}),
    page,
    maxResults: size,
    ...(hasNextPage ? { nextPage: page + 1 } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

/**
 * Fetch full metadata and the whole abstract for specific ids from a single database, graded like search
 * results (studyType, designTier, flags) and with the MeSH headings that search leaves out.
 * Throws INVALID_INPUT for an unknown database.
 *
 * Ids are trimmed, and each is fetched once however often and however it is spelled ("PMID:9500320",
 * "00009500320" and " 9500320 " are one PubMed id, see {@link DatabaseAdapter.normalizeId}), so a record comes
 * back once, in the order of its first id. Ids are fetched as the adapter writes them, case included: ChinaRxiv
 * answers `CHINAXIV-202401.00027` with a 404, so only an adapter whose database ignores case folds it. `missing`
 * lists the ids as the caller sent them (trimmed), each spelling once, so that the caller can match them up, and
 * its warning counts the ids behind them; an empty id asks for nothing and is missing.
 *
 * @param adapter explicit adapter; defaults to the one named by `input.database`.
 */
export async function fetchLiterature(
  input: LiteratureFetchInput,
  cache: Cache = new LRUBackend(),
  adapter?: DatabaseAdapter,
): Promise<FetchOutput> {
  const resolved = adapter ?? getAdapter(input.database);
  if (!resolved) throw unknownDatabase([input.database]);

  const warnings: string[] = [];
  const sent = [...new Set(input.ids.map((id) => id.trim()))];
  const canonical = (id: string): string => resolved.normalizeId?.(id) ?? id;
  // Exact, not case-folded: "ru-196201.58177" and "RU-196201.58177" are two lookups at ChinaRxiv, and only the first finds the record.
  const wanted = new Set<string>();
  for (const id of sent) wanted.add(canonical(id));
  wanted.delete("");
  const ids = [...wanted];
  const fetched =
    ids.length === 0
      ? []
      : resolved.fetchFull
        ? await resolved.fetchFull(ids, cache)
        : await resolved.fetch(ids, cache, (w) => warnings.push(w));
  // A PMCID and the PMID of its record are two ids, and Europe PMC returns that record for each.
  const articles = [...new Map(fetched.map((a) => [a.id, a])).values()];
  // Case-insensitive: adapters return canonical ids ("PPR123456") for any input case, so a record found for
  // one spelling of an id also covers a spelling of other case sent beside it. A PMCID
  // fetched from Europe PMC comes back under its PMID, so it counts as found through `pmcid`.
  const found = new Set(
    articles.flatMap((a) => [a.id, a.pmcid]).filter((id): id is string => !!id).map((id) => id.toUpperCase()),
  );
  const missing = sent.filter((id) => !found.has(canonical(id).toUpperCase()));
  // Spellings of one id are one id that could not be fetched.
  const unfetched = new Set(missing.map(canonical)).size;
  if (unfetched > 0) warnings.push(`${unfetched} id(s) could not be fetched from ${resolved.name}.`);

  return { articles: articles.map((a) => classifyArticle(a)), missing, ...(warnings.length > 0 ? { warnings } : {}) };
}
