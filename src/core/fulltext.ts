/**
 * Full-text resolution + extraction.
 *
 * Given a PMID (and optionally a DOI), a PMCID, a Europe PMC preprint id or other
 * Europe PMC id, or a ChinaXiv or RussiaRxiv id, try — in order — the machine's
 * access paths, and return the article body as markdown:
 *
 *   0. ChinaRxiv      — for a ChinaXiv or RussiaRxiv id: its API's translated text
 *   1. Europe PMC     — its full-text API, when the record has a PMCID (or is a
 *                       PMCID or preprint id): open access, with tables
 *   2. Unpaywall      — free, aggregates every open-access copy of a DOI; PMC and
 *                       Europe PMC copies come from Europe PMC's full-text API
 *   3. Proxy          — an institutional EZproxy prefix, if configured
 *   4. Direct DOI     — https://doi.org/{DOI} (works on IP-authed networks / OA)
 *   5. Fallback       — the abstract (cut to `maxChars`, and never paged), with
 *                       `source: "none"` and a warning that says what each
 *                       location answered
 *
 * The abstract of a PMID comes from PubMed. For any other id (a preprint's, another
 * Europe PMC source's such as CBA:… or IND…, or another database's passed with its
 * DOI) it comes from the record that database's adapter holds, and the DOI of Europe
 * PMC's record opens steps 2 to 4 for a PMCID, preprint or other Europe PMC id passed
 * without one (see lookUpRecord in ./fulltext/record-lookups.ts). An id of Europe PMC's other sources that it has
 * no record of (or can't be reached for), given without a DOI, is NOT_FOUND. A PMCID or
 * preprint id is, only when no route found its text and Europe PMC answers that it has no
 * record (a lookup that fails is no answer, see findRecord in ./fulltext/record-lookups.ts; a real id without
 * open-access text gets the abstract); so is a ChinaXiv or RussiaRxiv id that ChinaRxiv
 * answers 404 for.
 *
 * What a call fetches a text from is settled before anything is read from the cache: the PMCID of a PMC or preprint id
 * (a PMID's, read from its record), the DOI for Unpaywall and the proxy and direct routes, the ChinaRxiv id. The
 * record of an id is read first, and a DOI given with the id must be the one it holds (see {@link fetchFulltext}). A
 * text is cached under the source it was fetched from, never under the id a caller asked with (see
 * fulltextCacheKey), and a call is answered with the DOI that text belongs to: one id can't be given another
 * article's text, nor one DOI's text be returned under another.
 *
 * The warning opens with the article's standing when a record of it is known and flagged retracted, a notice,
 * or with an expression of concern (see standingNote in ./fulltext/standing.ts), whether or not a text was found. A record is
 * known from the cache (an earlier search or fetch, or this module's own lookups), or from a request made anyway:
 * esummary for a PMID, efetch for its abstract, the Europe PMC or ChinaRxiv record. Where no
 * request is made anyway and no cache holds a record, one is asked for beside the text's own request, which takes
 * far longer, and the text waits for it at most STANDING_WAIT_MS: Europe PMC's record for a PMCID or preprint id (a
 * search caches a record under its PMID, where a PMCID doesn't find it), and, for a text fetched by a DOI that no record
 * confirms (an id with no record of its own, whatever its shape, a PMID included, or a record that has no DOI or can't be
 * read in time), Europe PMC's record of the DOI: the record of the id says nothing of that DOI's text, so it isn't put into
 * the warning of it. On the abstract fallback, which the routes of that DOI led to, the records of both speak. A DOI's
 * record that couldn't be read in time (it came late, or the request failed) is said not to have been, since saying nothing
 * would read as a record without a flag.
 * Not for the later parts of a text (offset above 0), which the first call's lookup has served. It is read
 * from the records at every call and never stored with a text: a full text cached for 30 days is served with a
 * retraction recorded after it was cached.
 *
 * Only open-access (Europe PMC, Unpaywall) texts are cached; a proxy or direct
 * text may be licensed to the user alone, and a ChinaRxiv text is a translation of
 * a paper whose licence the record may leave blank (none of the 5 ChinaXiv records
 * read on 2026-11-16 stated one, `license` being null or empty; the 3 RussiaRxiv ones
 * said "open-access" or "cc-by"), served and not kept (see chinarxiv.ts).
 * A long text is returned in parts of at most `maxChars` characters; `offset`
 * reads on from where the last part ended. A text that isn't cached and goes on
 * is kept in memory while it is read (see READING_TTL_MS in ./fulltext/readings.ts), so that every
 * part comes from the same text.
 *
 * HTML is reduced to the article body with mozilla/readability, then converted
 * to markdown with turndown. A page counts as full text only if it holds text
 * beyond its abstract and front and back matter (see readPage in ./fulltext/article-page.ts): a
 * paywalled article's landing page shows the abstract and is otherwise short.
 * PDFs are extracted with pdf-parse and cleaned of page markers, margin line numbers and running headers
 * and footers (see cleanPdfText in ./pdf-text.ts). The heavy extraction libraries are imported
 * lazily so importing this module stays cheap, and every extraction dependency is
 * injectable for testing.
 *
 * Pages are fetched with `fetchPublic` (./public-fetch.ts), which refuses
 * loopback, private and link-local addresses at every redirect and caps the
 * body size: the URLs come from Unpaywall and DOI registrants, not from us.
 */

import { LRUBackend } from "./cache.js";
import type { Cache } from "./cache.js";
import { NcbiClient } from "./pubmed.js";
import type { FulltextInput, FulltextOutput } from "./types.js";
import { FulltextCall } from "./fulltext/call.js";
import type { FulltextDeps } from "./fulltext/deps.js";

export { fulltextCacheKey } from "./fulltext/cache-keys.js";
export type { FetchedResource, FulltextDeps, RecordDatabase, RecordSource } from "./fulltext/deps.js";
export { defaultHtmlToMarkdown } from "./fulltext/html-markdown.js";
export { defaultJatsToMarkdown } from "./fulltext/jats-markdown.js";
export { defaultPdfToText } from "./fulltext/pdf-to-text.js";
export { STANDING_WAIT_MS } from "./fulltext/standing-wait.js";

/**
 * Resolve and return the full text of a PubMed article, a PMC article or a Europe
 * PMC preprint, or of any article by its DOI.
 *
 * A DOI given with a PMID must be the DOI of the PMID's record, which is read to check it: another is refused with
 * INVALID_INPUT, naming both. Where the record can't be read the DOI given is used, and nothing is mislabelled by that,
 * since a text is cached under the source it was fetched from (see fulltextCacheKey).
 *
 * Its steps, in order, are those of `FulltextCall.run` (./fulltext/call.ts).
 *
 * @param cache reused across calls; caches open-access full texts for 30 days.
 * @param client injectable NCBI client, used to look up the DOI, PMCID and abstract.
 * @param deps injectable fetch/extraction seams; defaults hit the network.
 */
export async function fetchFulltext(
  input: FulltextInput,
  cache: Cache = new LRUBackend(),
  client: NcbiClient = new NcbiClient(),
  deps: FulltextDeps = {},
): Promise<FulltextOutput> {
  return new FulltextCall(input, cache, client, deps).run();
}
