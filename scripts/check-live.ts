/**
 * Asks each live upstream one or two small things through the library and checks the shape of what the library makes of
 * the answers, to notice when an upstream changes them. The unit tests are offline by rule, so nothing else does.
 *
 *   npm run check:live
 *
 * Run weekly by .github/workflows/live.yml, never on a pull request: an upstream's outage must not block a merge. Prints
 * a line per check, ok, CHANGED or UNREACHABLE (see check-live-outcome.ts), and exits 1 if any is CHANGED. UNREACHABLE
 * only warns, on GitHub Actions as an annotation of the run too.
 *
 * The records asked for are long-settled, and a check asserts only what can't change about them (an id, a type, a field
 * that is there), never a count or an order. Each check brings its own cache (one that keeps nothing) and adapter, so
 * that none is answered with what another fetched.
 */

import {
  errors,
  EuropePmcAdapter,
  ChinaRXivAdapter,
  fetchFulltext,
  fetchLiterature,
  NcbiClient,
  NullCache,
  PubMedAdapter,
  searchLiterature,
  SovietRxivAdapter,
  UnpaywallClient,
  type DatabaseAdapter,
  type GradedArticle,
} from "../src/core/index.js";
import { defaultFetchUrl } from "../src/core/fulltext/fetch-url.js";
import { SECOND_MS } from "../src/core/time.js";
import { checkClinicalTrials } from "./check-live-trials.js";
import { Changed, exitCode, expect, formatResult, formatWarning, runChecks, type Check } from "./check-live-outcome.js";

/** No upstream has more than two checks, which run in turn, so the whole run ends within a minute. */
const CHECK_TIMEOUT_MS = 25 * SECOND_MS;

/** A randomised controlled trial of 2002 with an abstract and MeSH headings (JAMA, Women's Health Initiative). */
const TRIAL_PMID = "12117397";
/** An open-access essay of 2005 in PLoS Medicine, under its three ids. */
const OPEN = { pmid: "16060722", pmcid: "PMC1182327", doi: "10.1371/journal.pmed.0020124" };
const EUROPE_PMC_HOST = "https://www.ebi.ac.uk/";
/**
 * Records asked of a ChinaRxiv corpus. Some have no abstract (`abstract_source: "none"`: 5 of the first 100 RussiaRxiv
 * records for `water`, the first three among them, 2026-12-23), so a page must be long enough not to hold only those.
 */
const PREPRINT_RESULTS = 20;

/**
 * Keeps what an efetch threw. fetchPubMed turns that into a warning and records without abstracts, which would read as a
 * changed answer when NCBI didn't answer at all.
 */
class WatchedNcbiClient extends NcbiClient {
  private efetchError: unknown;

  override async efetch(pmids: string[]): ReturnType<NcbiClient["efetch"]> {
    try {
      return await super.efetch(pmids);
    } catch (error) {
      this.efetchError = error;
      throw error;
    }
  }

  /** Throw what an efetch threw since the last call, if one did. */
  rethrowEfetchError(): void {
    const error = this.efetchError;
    this.efetchError = undefined;
    if (error) throw error;
  }
}

/** One client for the PubMed checks, so that its rate limiter paces all of their requests. */
const ncbi = new WatchedNcbiClient();

/** The record `id` among `articles`, with a title and an abstract. */
function record(articles: GradedArticle[], id: string): GradedArticle {
  const found = articles.find((a) => a.id === id);
  expect(found, `record ${id} is not in the answer`);
  expect(found.title, `record ${id} has no title`);
  expect(found.abstract, `record ${id} has no abstract`);
  return found;
}

function expectTrialType(article: GradedArticle): void {
  expect(article.studyType === "randomized-controlled-trial", `record ${article.id} is read as ${article.studyType}, not as a randomised trial`);
}

async function pubmedSearch(): Promise<void> {
  const { articles } = await searchLiterature({ query: `${TRIAL_PMID}[uid]`, database: "pubmed" }, new NullCache(), [new PubMedAdapter(ncbi)]);
  ncbi.rethrowEfetchError();
  expectTrialType(record(articles, TRIAL_PMID));
}

async function pubmedFetch(): Promise<void> {
  const { articles } = await fetchLiterature({ ids: [TRIAL_PMID], database: "pubmed" }, new NullCache(), new PubMedAdapter(ncbi));
  ncbi.rethrowEfetchError();
  const article = record(articles, TRIAL_PMID);
  expectTrialType(article);
  expect(article.meshHeadings?.length, `record ${article.id} has no MeSH headings`);
}

async function europePmcSearch(): Promise<void> {
  const { articles } = await searchLiterature({ query: `${OPEN.pmid}[uid]`, database: "europepmc" }, new NullCache(), [new EuropePmcAdapter()]);
  const { pmcid, doi } = record(articles, OPEN.pmid);
  expect(pmcid === OPEN.pmcid, `PMCID of ${OPEN.pmid} is ${pmcid}, not ${OPEN.pmcid}`);
  expect(doi?.toLowerCase() === OPEN.doi, `DOI of ${OPEN.pmid} is ${doi}, not ${OPEN.doi}`);
}

async function europePmcFulltext(): Promise<void> {
  const adapter = new EuropePmcAdapter();
  // The request for the text that failed: fetchFulltext says so only in the words of a warning.
  let failed: Error | undefined;
  const result = await fetchFulltext({ id: OPEN.pmcid }, new NullCache(), ncbi, {
    adapter: () => adapter,
    // Europe PMC only: no Unpaywall, no proxy, no publisher's page.
    unpaywall: new UnpaywallClient({ email: "" }),
    proxyPrefix: "",
    fetchUrl: async (url, timeoutMs) => {
      if (!url.startsWith(EUROPE_PMC_HOST)) throw new Error("not asked by this check");
      try {
        const res = await defaultFetchUrl(url, timeoutMs);
        if (!res.ok) failed = errors.network(`Europe PMC returned HTTP ${res.status} for the full text`, res.status);
        return res;
      } catch (error) {
        const aborted = error instanceof Error && error.name === "AbortError";
        const why = aborted ? `no answer within ${timeoutMs / SECOND_MS} s` : error instanceof Error ? error.message : String(error);
        failed = errors.network(`Europe PMC's full text: ${why}`);
        throw error;
      }
    },
  });
  if (result.source !== "europepmc") throw failed ?? new Changed(`no full text of ${OPEN.pmcid}: ${result.warning}`);
  expect(result.format === "markdown", `full text is ${result.format}, not markdown`);
  expect(/^#{1,6} /m.test(result.fulltext ?? ""), "full text has no section heading");
}

/** A search of one ChinaRxiv corpus with a word it has many records for. */
async function preprintSearch(adapter: DatabaseAdapter, query: string): Promise<void> {
  const { articles } = await searchLiterature({ query, database: adapter.id, maxResults: PREPRINT_RESULTS }, new NullCache(), [adapter]);
  expect(articles.length, `no records for "${query}"`);
  for (const a of articles) {
    expect(a.id && a.title && a.database === adapter.id, `a record lacks an id, a title or its database: ${a.id}`);
  }
  expect(articles.some((a) => a.abstract), "no record has an abstract");
}

async function unpaywallLookup(): Promise<void> {
  const answer = await new UnpaywallClient({ answerTtlMs: 0 }).lookup(OPEN.doi);
  if (answer.status === "failed") {
    const what = answer.httpStatus ? `returned HTTP ${answer.httpStatus}` : "gave no readable answer";
    throw errors.network(`Unpaywall ${what}`, answer.httpStatus);
  }
  expect(answer.status === "found", `status "${answer.status}" for ${OPEN.doi}`);
  expect(answer.result.isOa && answer.result.urls.length, `${OPEN.doi} has no open-access URL`);
}

/** One list per upstream. */
const UPSTREAMS: Check[][] = [
  [
    { name: "PubMed search", run: pubmedSearch },
    { name: "PubMed fetch", run: pubmedFetch },
  ],
  [
    { name: "Europe PMC search", run: europePmcSearch },
    { name: "Europe PMC full text", run: europePmcFulltext },
  ],
  [
    { name: "ChinaXiv search", run: () => preprintSearch(new ChinaRXivAdapter(), "diabetes") },
    { name: "RussiaRxiv search", run: () => preprintSearch(new SovietRxivAdapter(), "water") },
  ],
  [{ name: "Unpaywall lookup", run: unpaywallLookup }],
  [{ name: "ClinicalTrials.gov search and fetch", run: checkClinicalTrials }],
];

const results = await runChecks(UPSTREAMS, CHECK_TIMEOUT_MS);
for (const result of results) console.log(formatResult(result));
if (process.env.GITHUB_ACTIONS === "true") {
  for (const result of results.filter((r) => r.outcome === "UNREACHABLE")) console.log(formatWarning(result));
}
// Exit once stdout is flushed: a request that outlived its check must not keep the process up.
process.stdout.write("", () => process.exit(exitCode(results)));
