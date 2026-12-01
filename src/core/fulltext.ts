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
 * without one (see {@link lookUpRecord}). An id of Europe PMC's other sources that it has
 * no record of (or can't be reached for), given without a DOI, is NOT_FOUND. A PMCID or
 * preprint id is, only when no route found its text and Europe PMC answers that it has no
 * record (a lookup that fails is no answer, see {@link findRecord}; a real id without
 * open-access text gets the abstract); so is a ChinaXiv or RussiaRxiv id that ChinaRxiv
 * answers 404 for.
 *
 * What a call fetches a text from is settled before anything is read from the cache: the PMCID of a PMC or preprint id
 * (a PMID's, read from its record), the DOI for Unpaywall and the proxy and direct routes, the ChinaRxiv id. The
 * record of an id is read first, and a DOI given with the id must be the one it holds (see {@link fetchFulltext}). A
 * text is cached under the source it was fetched from, never under the id a caller asked with (see
 * {@link fulltextCacheKey}), and a call is answered with the DOI that text belongs to: one id can't be given another
 * article's text, nor one DOI's text be returned under another.
 *
 * The warning opens with the article's standing when a record of it is known and flagged retracted, a notice,
 * or with an expression of concern (see {@link standingNote}), whether or not a text was found. A record is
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
 * is kept in memory while it is read (see {@link READING_TTL_MS}), so that every
 * part comes from the same text.
 *
 * HTML is reduced to the article body with mozilla/readability, then converted
 * to markdown with turndown. A page counts as full text only if it holds text
 * beyond its abstract and front and back matter (see {@link readPage}): a
 * paywalled article's landing page shows the abstract and is otherwise short.
 * PDFs are extracted with pdf-parse and cleaned of page markers, margin line numbers and running headers
 * and footers (see {@link cleanPdfText}). The heavy extraction libraries are imported
 * lazily so importing this module stays cheap, and every extraction dependency is
 * injectable for testing.
 *
 * Pages are fetched with `fetchPublic` (./public-fetch.ts), which refuses
 * loopback, private and link-local addresses at every redirect and caps the
 * body size: the URLs come from Unpaywall and DOI registrants, not from us.
 */

import { LRUCache } from "lru-cache";
import type { DatabaseAdapter } from "./adapters/types.js";
import { canonicalPmid } from "./adapters/util.js";
import type { Cache } from "./cache.js";
import { LRUBackend } from "./cache.js";
import { errors, isMedResearchError } from "./errors.js";
import { classifyDesign } from "./grader.js";
import { cleanPdfText } from "./pdf-text.js";
import { BlockedUrlError, fetchPublic } from "./public-fetch.js";
import { NcbiClient } from "./pubmed.js";
import { MINUTE_MS } from "./time.js";
import type { Article, CorrectionType, FulltextInput, FulltextOutput, FulltextSource, RecordFlag } from "./types.js";
import { UnpaywallClient } from "./unpaywall.js";
import type { UnpaywallLookup } from "./unpaywall.js";
import { envSetting, USER_AGENT } from "./version.js";

const DEFAULT_MAX_CHARS = 50_000;
const DEFAULT_TIMEOUT_MS = 20_000;
/**
 * How long, counted from the start of a call, the text of a PMCID or preprint waits for Europe PMC's record of it, and,
 * counted from when it is asked for, the text of a DOI that no record confirms for Europe PMC's record of the DOI, which
 * are asked for beside the text's own request, for the article's standing (see {@link fetchFulltext}). On 2026-11-16 the record of PMC12905075 by PMCID
 * answered in 50-301 ms (5 requests) and the text, `fullTextXML`, in 3.8-6.1 s (4 requests); the esummary of its PMID
 * 41695609 answered in 211-706 ms (8 requests: 5 alone, 3 inside a call), while 5 calls given the PMID and its DOI took
 * 1.1-21.0 s, one of which found no text. The record is there long before the text, and only a lookup that outlasts this is
 * left out of the warning (the warning then says, for a DOI's record, that its status wasn't checked). It is also the longest a call that was given a DOI waits for the record of its id, which says
 * whether the DOI is the id's own and where else to fetch from; one that outlasts it goes on with the DOI unchecked. A PMID
 * given alone waits for its esummary as long as it takes: without it there is no DOI to go on.
 */
export const STANDING_WAIT_MS = 3_000;
/** Extracted text shorter than this is treated as a paywall stub / failed extraction. */
const MIN_FULLTEXT_CHARS = 500;
/**
 * Text an HTML page must hold besides its abstract, front and back matter to count
 * as full text, about 300 words. arXiv's abstract page for 10.48550/arXiv.1706.03762
 * converted to 2,357 characters, abstract and metadata only, and passed the
 * 500-character check as full text (2026-10-20).
 */
const MIN_BODY_CHARS = 2000;
/** The most of an "Abstract" section taken for the abstract: past it, the page has nested its body under that heading. */
const MAX_ABSTRACT_CHARS = 3000;
/** Europe PMC's REST API; `<PMCID>/fullTextXML` returns an open-access article as JATS XML. */
const EUROPE_PMC_FULLTEXT = "https://www.ebi.ac.uk/europepmc/webservices/rest/";
const isPmid = (id: string): boolean => /^\d+$/.test(id);
/** Ids Europe PMC's full-text API takes as they are: PMCIDs, and preprint ids (for preprints it has the text of). */
const EUROPE_PMC_ID = /^(?:PMC|PPR)\d+$/i;
/**
 * The ids of Europe PMC's other sources, as its search returns them (checked 2026-11-16, each found again by its exact
 * id query): "SRC:digits" for the numeric ids of a source other than MED, which would collide with PMIDs (CBA:644335 of
 * Chinese Biological Abstracts, ETH:836421), and letters then digits for the rest (IND609546324 of AGR, US2012071552
 * and WO2012049332 of PAT, C2201 of CTX, NBK625970). A bare number is a PMID.
 */
const EUROPE_PMC_OTHER_ID = /^(?:[A-Za-z]{3}:\d+|[A-Za-z]{1,5}\d[A-Za-z0-9]*)$/;
/** ChinaRxiv's ids, as its API issues them (2026-11-16): ChinaXiv's `chinaxiv-YYYYMM.NNNNN`, RussiaRxiv's `ru-YYYYMM.NNNNN`. */
const CHINARXIV_ID = /^(chinaxiv|ru)-\d{6}\.\d+$/i;
/** Sources whose texts are open access, and so may be cached. */
const OPEN_ACCESS_SOURCES: ReadonlySet<string> = new Set(["europepmc", "unpaywall"]);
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

/** A resource fetched from an arbitrary URL. Either `text` (HTML) or `bytes` (PDF) is set. */
export interface FetchedResource {
  ok: boolean;
  status: number;
  contentType: string;
  /** URL after redirects — used as the base for relative links during HTML extraction. */
  finalUrl: string;
  text?: string;
  bytes?: Uint8Array;
}

/**
 * What `fetchFulltext` asks of the adapter of a database whose ids PubMed doesn't know: a record by id,
 * and from ChinaRxiv's the complete record and the translated text.
 */
export type RecordSource = Pick<DatabaseAdapter, "fetch" | "fetchFull"> & {
  /**
   * The record of an id: null when the database answers that it has none, and a throw when the request fails, which
   * `fetch` can't tell (it returns no record for either). Without it, an id nothing found is never reported NOT_FOUND.
   */
  find?(id: string, cache: Cache): Promise<Article | null>;
  /** The text of a record, or null when there is none; throws NOT_FOUND when the database has no such record, and when the request fails. */
  fetchText?(id: string): Promise<string | null>;
  /** The record that holds a DOI, or null when there is none; throws when the request fails. */
  fetchByDoi?(doi: string): Promise<Article | null>;
};

/** The databases whose records `fetchFulltext` reads for an id PubMed doesn't know, and for a DOI (Europe PMC's). */
export type RecordDatabase = "europepmc" | "chinaxiv" | "russiarxiv";

/** Injectable seams. Defaults hit the network and load the extraction libraries. */
export interface FulltextDeps {
  /** Unpaywall client. Defaults to one configured from env, for the NCBI client's `tool`. */
  unpaywall?: UnpaywallClient;
  /**
   * The adapter holding the records of a database, for an id that isn't a PMID: the abstract, the DOI
   * Europe PMC has for a preprint, and ChinaRxiv's translated text; from Europe PMC's, also the record of a DOI
   * given with an id that names none, for its standing. Defaults to the registry's, so a
   * search's records, which the adapters keep in memory and in the cache, are found without a request.
   * Returns undefined for a database it has no adapter for.
   */
  adapter?: (database: RecordDatabase) => RecordSource | undefined | Promise<RecordSource | undefined>;
  /** Fetch a URL, classifying the body as HTML text or PDF bytes. */
  fetchUrl?: (url: string, timeoutMs: number) => Promise<FetchedResource>;
  /** Reduce an HTML document to the article body and convert it to markdown. */
  htmlToMarkdown?: (html: string, url: string) => Promise<string>;
  /** Convert a JATS XML article (Europe PMC's full-text API) to markdown. */
  jatsToMarkdown?: (xml: string) => Promise<string>;
  /** Extract plain text from a PDF. */
  pdfToText?: (bytes: Uint8Array) => Promise<string>;
  /** Institutional proxy prefix. Defaults to $MED_RESEARCH_PROXY_PREFIX. */
  proxyPrefix?: string;
  /** The most characters returned per call, and the ceiling for `FulltextInput.maxChars`. Defaults to $MED_RESEARCH_FULLTEXT_MAX_CHARS, then 50000. */
  maxChars?: number;
  /** Per-fetch timeout in ms. Default 20000. */
  timeoutMs?: number;
  /** Clock, injectable for tests. Defaults to Date.now. */
  now?: () => number;
}

interface Extracted {
  fulltext: string;
  format: "markdown" | "pdf";
  /** Said with the text: that it is a machine translation. */
  warning?: string;
}

type Source = Exclude<FulltextSource, "none">;

/** The sources whose texts are cached, each fetched by one thing: Europe PMC's API by PMCID, Unpaywall's copies by DOI. */
type CachedSource = Extract<Source, "europepmc" | "unpaywall">;

/**
 * Where an open-access text is cached: under the source it was fetched from, and what it was fetched by, never under
 * the id (or the DOI) a caller asked with. A call settles that from the record of the id before it reads the cache, so
 * a caller can't have one article's text stored under another's id, and the DOI given with an id can't relabel it.
 * `ref` is a PMCID (as Europe PMC writes it, upper case) for "europepmc" and a DOI (which has no case) for "unpaywall".
 * The prefix keeps these keys apart from the id-only keys earlier versions wrote, which a persistent cache may still
 * hold, even for an id a caller made up: those entries are never read again, and expire.
 */
export function fulltextCacheKey(source: CachedSource, ref: string): string {
  return `source:${source}:${source === "unpaywall" ? ref.toLowerCase() : ref.toUpperCase()}`;
}

/**
 * Where an entry is kept that names the key a PMID's text is cached under, so that a text still cached can be served
 * while the PMID's record can't be read (a summary lasts 7 days, a text 30, and PubMed can be down). The call writes it
 * only for a source the PMID's own record gave, never for a DOI that was given and couldn't be confirmed, so it can
 * name only the PMID's own text. It is kept in the abstracts, as a string (that key), and not among the full texts: it
 * must outlast the summary, which the summaries don't, and it must not take a place from the texts, of which an
 * in-memory cache holds few, one per PMID read. Abstracts are only ever read under a PMID, so no id can name it.
 */
const pointerKey = (pmid: string): string => `pointer:${pmid}`;

/** What is said with a text served without its record, found through the entry for its PMID (see {@link pointerKey}). */
const UNCHECKED_NOTE = "PubMed couldn't be reached, so the paper's retraction and correction status wasn't checked.";

/** A proxy, direct or ChinaRxiv text being read in parts. */
interface Reading extends Extracted {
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

/** Why a location yielded no full text, for the fallback warning. */
interface Miss {
  source: Source;
  kind: "status" | "refused" | "unreachable" | "abstract-only" | "no-text";
  /** HTTP status, and the host that answered it, for `kind: "status"`. */
  status?: number;
  host?: string;
}

/**
 * Resolve and return the full text of a PubMed article, a PMC article or a Europe
 * PMC preprint, or of any article by its DOI.
 *
 * A DOI given with a PMID must be the DOI of the PMID's record, which is read to check it: another is refused with
 * INVALID_INPUT, naming both. Where the record can't be read the DOI given is used, and nothing is mislabelled by that,
 * since a text is cached under the source it was fetched from (see {@link fulltextCacheKey}).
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
  // A PMID is its digits: "PMID:9500320" and Europe PMC's "MED:9500320" (also "00009500320") are read as 9500320, as
  // literature_fetch reads them, and the result's id is the PMID. MED:… was looked up as an id of another Europe PMC
  // source and came back NOT_FOUND.
  const id = canonicalPmid(String(input.id ?? "").trim());
  const inputDoi = normalizeDoi(input.doi);
  // A numeric PMID, an id Europe PMC's full-text API takes, a ChinaRxiv id, another id Europe PMC may hold
  // a record of, or a supplied DOI is enough to proceed. Any other id can arrive with a DOI, and DOI-based
  // resolution is database-agnostic. Without one there's nothing to resolve.
  const europePmcId = EUROPE_PMC_ID.test(id) ? id.toUpperCase() : undefined;
  // ChinaXiv and RussiaRxiv ids are lowercase, as the API issues them; the corpus is the id's prefix.
  const chinarxivMatch = CHINARXIV_ID.exec(id);
  const chinarxivId = chinarxivMatch ? id.toLowerCase() : undefined;
  const chinarxivCorpus: RecordDatabase | undefined = chinarxivMatch ? (chinarxivMatch[1]!.toLowerCase() === "ru" ? "russiarxiv" : "chinaxiv") : undefined;
  // An id of Europe PMC's other sources (CBA:…, IND…): looked up there like a preprint's. The checks above come first, so
  // that neither a ChinaRxiv id (it has a hyphen) nor a bare number (a PMID) can reach it.
  const otherId = !isPmid(id) && !europePmcId && !chinarxivId && EUROPE_PMC_OTHER_ID.test(id) ? id.toUpperCase() : undefined;
  if (!isPmid(id) && !inputDoi && !europePmcId && !chinarxivId && !otherId) {
    // A doi that was given but isn't one (a record's url, say) is a mistake to name, not a missing doi.
    if (input.doi?.trim()) throw errors.notADoi(input.doi.trim());
    throw errors.noDoi(String(input.id ?? ""), false);
  }

  const offset = input.offset ?? 0;
  if (!Number.isInteger(offset) || offset < 0) throw errors.invalidInput("offset must be a whole number of characters, 0 or more.");
  if (input.maxChars !== undefined && (!Number.isInteger(input.maxChars) || input.maxChars < 1)) {
    throw errors.invalidInput("maxChars must be a whole number of characters, 1 or more.");
  }
  const limit = deps.maxChars ?? envMaxChars() ?? DEFAULT_MAX_CHARS;
  const maxChars = Math.min(input.maxChars ?? limit, limit);
  const now = deps.now ?? Date.now;
  const proxyPrefix = deps.proxyPrefix === undefined ? envSetting("MED_RESEARCH_PROXY_PREFIX") : deps.proxyPrefix.trim() || undefined;

  // The key records of this id are kept under: the id as Europe PMC and ChinaRxiv write it. An id of none of those shapes,
  // which arrives with a DOI, names no record: the DOI is all there is to go by, and no cache is read under the id.
  const recordId = chinarxivId ?? europePmcId ?? otherId ?? (isPmid(id) ? id : undefined);
  // An id with a record of its own to check a DOI against: a PMID, a PMCID or preprint id, another id of Europe PMC's.
  // (ChinaRxiv's records carry no DOI.)
  const checkable = recordId !== undefined && !chinarxivId;
  // What the call knows of the article's record. `article` is the summary used to resolve it (below); `looked` holds
  // the records of the id fetched on the way, so that a cache that stores nothing doesn't hide them from the warning;
  // `idRecord` is the id's own, whose DOI is the one a text fetched by the id's PMCID belongs to; `byDoi` holds the
  // records looked up by the DOI given.
  let article: Article | null = null;
  let idRecord: Article | undefined;
  const looked: Article[] = [];
  const byDoi: Article[] = [];
  /** The DOI the text is looked for by: given, or the record's. */
  let doi: string | undefined;
  /**
   * Whether the DOI given is not known to be the id's own: the id's record has no DOI to confirm it with, it couldn't
   * be read in time, there is no such record (a PMID that PubMed has none of, an id of none of the shapes above, a
   * ChinaRxiv id). A text fetched by that DOI is that DOI's, and the id's record has nothing to say of it; the DOI's
   * record speaks for it, and beside the id's on the abstract fallback (see `standingOf`).
   */
  let doiUnconfirmed = Boolean(inputDoi);
  const startedAt = now();
  /** `promise`'s value, but waiting for it no longer than STANDING_WAIT_MS from the start of the call. */
  const standingWait = <T>(promise: Promise<T>): Promise<T | undefined> => within(Math.max(0, STANDING_WAIT_MS - (now() - startedAt)), promise);
  /**
   * The warning's first words: what the records say about the article's standing (see {@link standingNote}). The text of
   * a `source` is the article of the id for Europe PMC's (by the id's PMCID) and ChinaRxiv's: the records of the id
   * speak for it, and the DOI's never do. A text of the DOI (Unpaywall, proxy, direct) is the id's only while the DOI
   * is: otherwise only the records looked up by the DOI speak for it. The abstract returned in place of a text (no
   * source) is the id's, and the routes that found no text were those of the DOI: the records of the id speak for the
   * abstract, and those of the DOI too while no record of the id confirms it. That holds whatever the id is: a PMID
   * whose record is missing or has no DOI, a PMCID, an id of no record at all.
   *
   * Two things are said where the DOI's records are in play. On the fallback, whose abstract is the id's, when the id
   * names an article of its own, which may be another than the DOI's, a flag that only the DOI's record has is said to be
   * the DOI's paper's, naming the flag when the id's record has others (a text of the DOI is that paper's, and needs no
   * saying). And when the DOI's record was not read (it came late, or the request failed; Europe PMC's answer that it has
   * none is an answer), the warning says that the paper's standing wasn't checked, as for a PMID's text served without
   * its record. Not for the later parts of a text, which ask for no record.
   */
  const standingOf = (source: Source | undefined, ...more: (Article | undefined)[]): string | undefined => {
    const doiRoute = source === "unpaywall" || source === "proxy" || source === "direct";
    const own = [article, ...looked, ...cachedRecords(cache, recordId)];
    const ofDoi = [...byDoi, ...cachedRecords(cache, undefined, doi)];
    const doiSpeaks = doiRoute || (source === undefined && doiUnconfirmed);
    const ofId = doiRoute && doiUnconfirmed ? [] : own;
    const flagged = standingNote([...ofId, ...(doiSpeaks ? ofDoi : []), ...more]);
    // Flags that only the DOI's record has, while the id names an article that no record has shown to be the DOI's. A flag the
    // id's own record has too is not the DOI's alone (the two may be one paper, or two), so only the others are named.
    const nameable = source === undefined && doiUnconfirmed && recordId !== undefined;
    const idFlags = nameable ? standingFlags([...ofId, ...more]) : [];
    const doiOnly = nameable ? standingFlags(ofDoi).filter((flag) => !idFlags.includes(flag)) : [];
    const named =
      flagged !== undefined && doiOnly.length > 0
        ? `${flagged} ${
            idFlags.length === 0
              ? `It is the paper of doi ${doi} that is flagged;`
              : `The ${doiOnly.map((flag) => STANDING_LABELS[flag]).join(" and ")} flag${doiOnly.length > 1 ? "s belong" : " belongs"} to the paper of doi ${doi};`
          } no record of ${id} confirms that DOI.`
        : flagged;
    const unchecked =
      doiSpeaks && doiUnconfirmed && offset === 0 && ofDoi.length === 0 && !doiAnswered
        ? `Europe PMC's record of doi ${doi} couldn't be read in time, so that paper's retraction and correction status wasn't checked.`
        : undefined;
    return joinNotes(named, unchecked);
  };
  const standing = (...more: (Article | undefined)[]): string | undefined => standingOf(undefined, ...more);

  // The record of an id PubMed doesn't know, from the database that holds it; of a PMID, PubMed's esummary, which is read
  // before the call resolves (below); of a DOI that no record of an id confirms, Europe PMC's. Each is looked up once,
  // when first needed.
  const adapterFor = deps.adapter ?? defaultAdapter;
  let recordLookup: Promise<Article | undefined> | undefined;
  let doiLookup: Promise<Article | undefined> | undefined;
  /** Whether Europe PMC has answered the lookup of the DOI's record, with a record or with none. */
  let doiAnswered = false;
  const recordOfDoi = (d: string): Promise<Article | undefined> =>
    (doiLookup ??= lookUpByDoi(d, cache, adapterFor).then((found) => {
      if (found) byDoi.push(found);
      // Europe PMC's answer that it has no record (null) is an answer; a request that failed or hasn't come is none.
      if (found !== undefined) doiAnswered = true;
      return found ?? undefined;
    }));
  const record = (): Promise<Article | undefined> =>
    (recordLookup ??= recordId
      ? (isPmid(id) ? lookUpSummary(id, cache, client) : lookUpRecord(recordId, chinarxivCorpus, cache, adapterFor)).then((found) => {
          // ChinaRxiv's is passed to the warning where it is read: its text may be served in parts.
          if (found && !chinarxivId) looked.push(found);
          idRecord ??= found;
          return found;
        })
      : recordOfDoi(inputDoi!));

  // A PMCID or preprint id whose record no cache holds and which the text's own request doesn't return: asked for beside
  // that request, so that the warning can open with the article's standing. A PMCID alone never finds a record a search
  // cached under its PMID, so a retracted paper's text would be returned with nothing to say so. The text waits for the
  // record at most STANDING_WAIT_MS from here (the record is usually there within the first half second, long before
  // the text), and a lookup that fails or is late is left out: it goes on, and its record is kept for the next call.
  // Not for the later parts of a text, which the first call's lookup has served.
  const standingLookup: Promise<unknown> | undefined =
    europePmcId && offset === 0 && cachedRecords(cache, recordId).length === 0 ? within(STANDING_WAIT_MS, record()) : undefined;

  // The same for a DOI that is not known to be the id's own (see `doiUnconfirmed`): the record of the DOI, from Europe
  // PMC, is what a text of the DOI is flagged by. Started once, when such a text is about to be read or fetched, and
  // waited for there at most STANDING_WAIT_MS from when it starts, not from the start of the call: the wait for the id's
  // record, which this follows when that was late, would otherwise have used up the time this lookup needs.
  let doiStanding: Promise<unknown> | undefined;
  const doiStandingLookup = (): Promise<unknown> | undefined => {
    if (!doiUnconfirmed || !doi || offset > 0) return undefined;
    return (doiStanding ??= cachedRecords(cache, undefined, doi).length === 0 ? within(STANDING_WAIT_MS, recordOfDoi(doi)) : undefined);
  };

  // The part asked for. A proxy, direct or ChinaRxiv text that goes on is kept for the next part, and any other text
  // replaces it: the next part comes from the text this one came from. It is kept under the source it was fetched
  // from, the DOI with the proxy or the ChinaRxiv id, so that a call for another source can't continue it.
  const reading = readingsOf(cache);
  const readingKeyOf = {
    doi: (d: string): string => `doi:${d.toLowerCase()}\n${proxyPrefix ?? ""}`,
    chinarxiv: (cid: string): string => `chinarxiv:${cid}`,
  };
  /** The keys a text of this call could be kept under: its ChinaRxiv id's, and the DOI it resolves to. */
  const readingKeys = (): string[] =>
    [chinarxivId && readingKeyOf.chinarxiv(chinarxivId), doi && readingKeyOf.doi(doi)].filter((k): k is string => Boolean(k));
  /** Returns `text` as the part asked for, labelled with the DOI it belongs to. */
  const serve = (text: Extracted, source: Source, label: string | undefined): FulltextOutput => {
    // The standing is read from the records at every call, never stored with a text: a text cached for 30 days
    // is served with the warning of a retraction recorded after it was cached.
    const warning = joinNotes(standingOf(source), text.warning);
    const out: FulltextOutput = {
      id,
      ...(label ? { doi: label } : {}),
      source,
      ...part(text.fulltext, offset, maxChars),
      format: text.format,
      ...(warning ? { warning } : {}),
    };
    for (const key of readingKeys()) reading.delete(key);
    if (out.truncated && !OPEN_ACCESS_SOURCES.has(source)) {
      const key = source === "chinarxiv" ? chinarxivId && readingKeyOf.chinarxiv(chinarxivId) : label && readingKeyOf.doi(label);
      if (key) reading.set(key, { ...text, source, doi: label });
    }
    return out;
  };

  // The text of a PMID that an earlier call served, found through the entry kept for the PMID (see `pointerKey`): what
  // a call falls back to when the record can't be read, so that a text still cached is served while PubMed is down.
  const pointedText = (): FulltextOutput | undefined => {
    const pointer = cache.getAbstract(pointerKey(id));
    const target = pointer?.startsWith("source:") ? cache.getFulltext(pointer) : null;
    if (!pointer || !target || !pointer.startsWith(`source:${target.source}:`) || !OPEN_ACCESS_SOURCES.has(target.source)) return undefined;
    // The record is what the warning is read from, and there is none: say that the standing wasn't checked.
    return serve({ ...target, warning: UNCHECKED_NOTE }, target.source as Source, target.doi);
  };

  // 1. Resolve what the id stands for. The record of an id gives its DOI and PMCID, so it is read first, from the cache
  // or its database: for a PMID esummary, for the others the record Europe PMC holds. A DOI given with such an id is
  // checked against it, waiting for the record at most STANDING_WAIT_MS; where it can't be read in time the DOI given is
  // all there is (a failed request is no error then), and nothing is mislabelled by that: a text is cached under the
  // source it was fetched from, and the id's record doesn't speak for it (see `doiUnconfirmed`). Without a DOI a PMID
  // has nothing else to go on, and a failed request is an error of the call, unless a text of the PMID is still cached.
  article = recordId ? (cache.getSummary(recordId) ?? cache.getSummary(ownSummaryKey(recordId)) ?? cache.getSummary(`europepmc:${recordId}`)) : null;
  if (!article && checkable) {
    if (inputDoi) {
      article = (await standingWait(record())) ?? null;
    } else if (isPmid(id)) {
      try {
        article = (await esummaryOf(id, cache, client)) ?? null;
      } catch (err) {
        const pointed = pointedText();
        if (pointed) return pointed;
        throw err;
      }
    }
  }
  const recordDoi = checkable ? normalizeDoi(article?.doi) : undefined;
  if (inputDoi && recordDoi && inputDoi.toLowerCase() !== recordDoi.toLowerCase()) {
    throw errors.invalidInput(
      `The doi ${inputDoi} is not the DOI of ${isPmid(id) ? "PMID " : ""}${id}: its record has ${recordDoi}. Leave out doi, which is read from the record, or pass ${recordDoi}.`,
    );
  }
  doiUnconfirmed = Boolean(inputDoi) && !recordDoi;
  doi = inputDoi ?? normalizeDoi(article?.doi);

  // The abstract: the landing-page check needs it, and the fallback returns it. Looked up once, when first needed.
  let abstractLookup: Promise<string | undefined> | undefined;
  const abstract = (): Promise<string | undefined> =>
    (abstractLookup ??= resolveAbstract(id, article, cache, client, record, (record) => looked.push(record)));

  // An id of Europe PMC's other sources, given without a DOI, is what Europe PMC's record of it makes it: the abstract,
  // and a DOI when the record has one (a PMCID, as for a preprint, too). No record, nothing to go by.
  if (otherId && !article && !doi) {
    article = (await record()) ?? null;
    if (!article) throw input.doi?.trim() ? errors.notADoi(input.doi.trim()) : errors.noDoi(id, true);
    doi = normalizeDoi(article.doi);
  }
  const pmcid = europePmcId ?? (article?.pmcid && EUROPE_PMC_ID.test(article.pmcid) ? article.pmcid.toUpperCase() : undefined);

  // No DOI, PMCID or ChinaRxiv id → nothing to hand to a text or OA lookup. Degrade to the abstract.
  if (!doi && !pmcid && !chinarxivId) {
    if (!article) throw errors.notFound(id);
    const text = await abstract();
    // The record's url is all there is to go on for an id without a DOI (a patent's page, a Bookshelf book's).
    const reason = isPmid(id)
      ? "Could not resolve a DOI for this id, so no full-text source could be tried."
      : `Europe PMC's record for this id has no DOI, so no full-text source could be tried.${article.url ? ` A browser may open ${article.url}.` : ""}`;
    return noneResult(id, undefined, text, offset, maxChars, reason, standing());
  }

  // What a text is fetched by, for the sources that are cached: the PMCID for Europe PMC's API, the DOI for Unpaywall's
  // copies. The proxy and direct routes (and ChinaRxiv's text) are never cached, so they have none.
  const cacheKeyOf = (source: Source): string | undefined => {
    const ref = source === "europepmc" ? pmcid : source === "unpaywall" ? doi : undefined;
    return ref && (source === "europepmc" || source === "unpaywall") ? fulltextCacheKey(source, ref) : undefined;
  };
  /** The DOI of the id's own record, which is the one a text fetched by the id's PMCID belongs to. */
  const ownDoi = (): string | undefined =>
    [article, idRecord, ...cachedRecords(cache, recordId)].map((r) => normalizeDoi(r?.doi)).find(Boolean);

  /**
   * Leaves an entry for a PMID that names the key its text is kept under (see `pointerKey`), so that the text can be
   * found again without the PMID's record. Only for a source the PMID's own record gave: not a DOI that was given and
   * couldn't be confirmed.
   */
  const point = (key: string, source: CachedSource): void => {
    if (!isPmid(id) || (source === "unpaywall" && doiUnconfirmed)) return;
    if (cache.getAbstract(pointerKey(id)) !== key) cache.setAbstract(pointerKey(id), key);
  };

  /** The text kept for the source this call would fetch from, served; undefined when there is none. */
  const keptText = async (source: CachedSource): Promise<FulltextOutput | undefined> => {
    const key = cacheKeyOf(source);
    const cached = key ? cache.getFulltext(key) : null;
    // Only a text of the source it is kept for counts: a proxy or direct text, which 0.5.0 also cached, is never served.
    if (!key || !cached || cached.source !== source) return undefined;
    await standingLookup;
    if (source === "unpaywall") await doiStandingLookup();
    point(key, source);
    return serve(cached, source, cached.doi ?? (source === "europepmc" ? ownDoi() : doi));
  };

  // 2. A text being read in parts, then a cached one: either holds the whole text, so every part is cheap. The cache
  // is read for the sources this call fetches from, in the order it tries them below. From the start of a text, an
  // Unpaywall copy is not read before Europe PMC has been tried, where the id has a PMCID (see below): as on a cold
  // cache, Europe PMC's text is the one returned, so the same paper doesn't read differently depending on what an
  // earlier call kept. A later part reads every source kept before it goes to the network, since the part must come
  // from the text the first came from, and Europe PMC, which failed then, may answer now (or the record, which couldn't
  // be read then, can now).
  const current = offset > 0 ? readingKeys().map((key) => reading.get(key)).find(Boolean) : undefined;
  if (current) return serve(current, current.source, current.doi);
  const kept = (await keptText("europepmc")) ?? (pmcid && offset === 0 ? undefined : await keptText("unpaywall"));
  if (kept) return kept;

  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fetchUrl = deps.fetchUrl ?? defaultFetchUrl;
  const htmlToMarkdown = deps.htmlToMarkdown ?? defaultHtmlToMarkdown;
  const jatsToMarkdown = deps.jatsToMarkdown ?? defaultJatsToMarkdown;
  const pdfToText = deps.pdfToText ?? defaultPdfToText;

  // Fetch a URL and turn its body into text, or say why it yielded none.
  const extract = async (url: string, source: Source): Promise<Extracted | Miss> => {
    let res: FetchedResource;
    try {
      res = await fetchUrl(url, timeoutMs);
    } catch (err) {
      return { source, kind: err instanceof BlockedUrlError && err.reason === "address" ? "refused" : "unreachable" };
    }
    if (!res.ok) return { source, kind: "status", status: res.status, host: hostOf(res.finalUrl) ?? hostOf(url) };
    try {
      if (res.bytes) {
        // Cleaned here, before the text is cached or kept for the next part, so that totalChars and offset count the
        // text a caller reads (see cleanPdfText).
        const text = cleanPdfText(await pdfToText(res.bytes));
        return text.length >= MIN_FULLTEXT_CHARS ? { fulltext: text, format: "pdf" } : { source, kind: "no-text" };
      }
      if (res.text != null) {
        if (url.startsWith(EUROPE_PMC_FULLTEXT)) {
          // "" when Europe PMC has the article only as an abstract (see defaultJatsToMarkdown).
          const md = (await jatsToMarkdown(res.text)).trim();
          return md.length >= MIN_FULLTEXT_CHARS ? { fulltext: md, format: "markdown" } : { source, kind: "abstract-only" };
        }
        const page = readPage((await htmlToMarkdown(res.text, res.finalUrl)).trim());
        if (page.markdown.length < MIN_FULLTEXT_CHARS) return { source, kind: "no-text" };
        if (!isArticleBody(page, await abstract())) return { source, kind: "abstract-only" };
        return { fulltext: page.markdown, format: "markdown" };
      }
    } catch {
      /* an extraction library failed on this body */
    }
    return { source, kind: "no-text" };
  };

  // 3. Try each source's URLs in order; the first that yields a full text wins.
  const misses: Miss[] = [];
  const tried = new Set<string>();
  const attempt = async (source: Source, urls: string[]): Promise<FulltextOutput | null> => {
    for (const url of urls) {
      if (tried.has(url)) continue;
      tried.add(url);
      const got = await extract(url, source);
      if ("kind" in got) {
        misses.push(got);
        continue;
      }
      await standingLookup;
      if (source !== "europepmc") await doiStandingLookup();
      // Europe PMC's text is the PMCID's, so it belongs to the DOI of the record of that PMCID, not to one a caller gave;
      // any other source's is the DOI it was fetched for.
      const label = source === "europepmc" ? ownDoi() : doi;
      // Only open-access texts are cached, under the source they came from (see fulltextCacheKey), and with the DOI they
      // belong to. A proxy or direct text may be licensed to this user alone, and the cache can outlive the session or
      // serve other callers.
      const key = cacheKeyOf(source);
      if (key && (source === "europepmc" || source === "unpaywall")) {
        cache.setFulltext(key, { source, fulltext: got.fulltext, format: got.format, fetchedAt: now(), ...(label ? { doi: label } : {}) });
        point(key, source);
      }
      return serve(got, source, label);
    }
    return null;
  };

  // ChinaRxiv's API holds the text of a ChinaXiv or RussiaRxiv record, as a machine translation. The request
  // goes to the adapter's own host with its headers and rate limit; the id has been checked against CHINARXIV_ID.
  if (chinarxivId && chinarxivCorpus) {
    const source = "chinarxiv";
    try {
      const adapter = await adapterFor(chinarxivCorpus);
      const text = (await adapter?.fetchText?.(chinarxivId)) ?? "";
      if (text.length >= MIN_FULLTEXT_CHARS) {
        // In the text's own warning, which every part carries: a ChinaRxiv text is read in parts from memory.
        const found = await record();
        const note = joinNotes(standingNote([found]), translationNote(found));
        // Labelled with the DOI of ChinaRxiv's own record, if it has one, never the caller's: the text is a translation of
        // that record, and a part read later from memory carries the label too.
        return serve({ fulltext: text, format: "markdown", ...(note ? { warning: note } : {}) }, source, normalizeDoi(found?.doi));
      }
      misses.push({ source, kind: "no-text" });
    } catch (err) {
      // ChinaRxiv answered 404: it has no record of the id (see ChinaRxivApiAdapter.fetchText). Without a DOI there is nothing
      // else to try, so that is NOT_FOUND; with one, the DOI routes may still have the text, and the warning says 404.
      const unknown = isMedResearchError(err) && err.code === "NOT_FOUND";
      if (unknown && !doi) throw err;
      const rateLimited = isMedResearchError(err) && err.code === "RATE_LIMIT";
      misses.push(
        rateLimited
          ? { source, kind: "status", status: 429, host: "chinarxiv.org" }
          : unknown
            ? { source, kind: "status", status: 404, host: "chinarxiv.org" }
            : { source, kind: "unreachable" },
      );
    }
  }
  if (pmcid) {
    const out = await attempt("europepmc", [`${EUROPE_PMC_FULLTEXT}${pmcid}/fullTextXML`]);
    if (out) return out;
  }
  // An id without a DOI is a PMCID or preprint id here (or a ChinaRxiv one): the record may carry the DOI the
  // caller didn't have, which opens the Unpaywall and direct routes (a preprint's copy at medRxiv, say).
  if (!doi && !isPmid(id)) doi = normalizeDoi((await record())?.doi);
  // Europe PMC has been tried: an Unpaywall copy kept for the DOI, which was not read before, is served now.
  if (pmcid) {
    const keptCopy = await keptText("unpaywall");
    if (keptCopy) return keptCopy;
  }
  const unpaywall = deps.unpaywall ?? new UnpaywallClient({ tool: client.tool });
  let unpaywallAnswer: UnpaywallLookup | undefined;
  if (doi) {
    // Beside the lookup and the page requests, so that a text of a DOI no record confirms is flagged by the DOI's own.
    void doiStandingLookup();
    unpaywallAnswer = await safeLookup(unpaywall, doi);
    const urls = unpaywallAnswer.status === "found" ? openAccessUrls(unpaywallAnswer.result.urls) : [];
    const unpaywallOut = await attempt("unpaywall", urls);
    if (unpaywallOut) return unpaywallOut;
    if (proxyPrefix) {
      const out = await attempt("proxy", [proxyUrl(proxyPrefix, doi)]);
      if (out) return out;
    }
    const out = await attempt("direct", [`https://doi.org/${doi}`]);
    if (out) return out;
  }

  // 4. Fallback — nothing resolved. Return the abstract with what each location answered.
  let text = await abstract();
  const chinarxivRecord = chinarxivId ? await record() : undefined;
  await standingLookup;
  await doiStandingLookup();
  const doiUnknown = misses.some((m) => m.source === "direct" && m.kind === "status" && (m.status === 404 || m.status === 410) && m.host === "doi.org");
  if (doi && doiUnknown && !text) throw errors.doiNotFound(doi);
  // A PMCID or preprint id that no route found text for, and of which Europe PMC answers a lookup of the record with none,
  // names no article: not an outage, nor a paywall. How the full-text request failed says nothing either way: on 2026-11-27
  // Europe PMC answered it HTTP 500, after 4 to 27 s, both for PMC999999999, which doesn't exist, and for PMC6181682, which
  // does and has no open-access text. Only the record tells them apart, and a real one gets its abstract. A lookup that
  // failed is no answer about the id, and a DOI given is left to the routes above. The lookup is made again where the one
  // beside the text came back empty, which may have failed (see findRecord): a record it finds serves the abstract and the
  // standing, though not the DOI routes, which have run. A record the resolution above already holds (read from the cache,
  // or by the lookup that checks a DOI) is an answer too: the id names an article, and there is nothing to ask again.
  let retried: Article | undefined;
  if (europePmcId && !doi && !article && !(await record())) {
    const again = await findRecord(europePmcId, cache, adapterFor);
    if (again === null) throw errors.notFound(id, "Europe PMC");
    retried = again;
    text ??= again?.abstract;
  }
  return noneResult(
    id,
    doi,
    text,
    offset,
    maxChars,
    fallbackWarning({
      doi,
      pmcid,
      // Whether the id's record was read when the routes were chosen: without one, no DOI was known to try, which is not the
      // record having none. (`retried`, read later, doesn't count: its DOI, if it has one, opened no route.)
      recordRead: Boolean(article ?? idRecord),
      // None for a PMID (esummary carries no url, and a cached Europe PMC record of it would make the warning depend on the cache)
      // or a ChinaRxiv id (its record's url is the page that has just had no text; the translation note names the original).
      url: isPmid(id) || chinarxivId ? undefined : (article ?? idRecord)?.url,
      unpaywall: unpaywallAnswer,
      unpaywallSharedContact: unpaywall.sharedContact,
      proxyConfigured: Boolean(proxyPrefix),
      misses,
      abstractNotes: chinarxivId && text ? abstractNotes(chinarxivRecord) : [],
    }),
    standing(chinarxivRecord, retried),
  );
}

// ─── Resolution helpers ─────────────────────────────────────────

/**
 * Unpaywall's open-access URLs, in its order, with PMC and Europe PMC pages
 * replaced. Both allow automated downloading of articles only through their
 * APIs and bulk services: "Do not use any other automated processes for
 * downloading articles, even if you are only retrieving articles from the PMC
 * Article Datasets" (https://pmc.ncbi.nlm.nih.gov/about/copyright/, checked
 * 2026-10-19), and Europe PMC names its OAI, RESTful, SOAP and bulk services
 * as the only ones for automated downloading (https://europepmc.org/Copyright).
 * So a PMC or Europe PMC page becomes a request to Europe PMC's full-text API
 * for its PMCID, or is dropped when it has none.
 */
function openAccessUrls(urls: string[]): string[] {
  const out: string[] = [];
  for (const url of urls) {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      continue;
    }
    const host = parsed.hostname.toLowerCase();
    let target: string | null = url;
    if (host === "pmc.ncbi.nlm.nih.gov" || (/(^|\.)ncbi\.nlm\.nih\.gov$/.test(host) && /^\/pmc\//i.test(parsed.pathname))) {
      // Unpaywall's usual form is ".../pmc/articles/4974751", without the PMC prefix.
      const number = /\/articles\/(?:PMC)?(\d+)/i.exec(parsed.pathname)?.[1] ?? /PMC(\d+)/i.exec(parsed.search)?.[1];
      target = number ? `${EUROPE_PMC_FULLTEXT}PMC${number}/fullTextXML` : null;
    } else if (/(^|\.)europepmc\.org$/.test(host)) {
      // PMC articles and preprints (PPR…) have full text in the API; abstract pages don't.
      const id = /\b(PMC\d+|PPR\d+)\b/i.exec(parsed.pathname + parsed.search)?.[1];
      target = id ? `${EUROPE_PMC_FULLTEXT}${id.toUpperCase()}/fullTextXML` : null;
    }
    if (target && !out.includes(target)) out.push(target);
  }
  return out;
}

/** The client's answer; an injected client that throws counts as a failed lookup. */
async function safeLookup(client: UnpaywallClient, doi: string): Promise<UnpaywallLookup> {
  try {
    return await client.lookup(doi);
  } catch {
    return { status: "failed" };
  }
}

function proxyUrl(prefix: string, doi: string): string {
  return `${prefix.replace(/\/+$/, "")}/${doi}`;
}

function hostOf(url: string): string | undefined {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

/**
 * The record of a PMID, from PubMed's esummary, which carries its DOI and PMCID and the publication types and the
 * correction links the warning reads (see {@link standingNote}); kept for the next call as {@link esummaryOf} keeps
 * it. A failed lookup is no record: callers carry on without.
 */
async function lookUpSummary(id: string, cache: Cache, client: NcbiClient): Promise<Article | undefined> {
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
async function lookUpRecord(
  id: string,
  corpus: RecordDatabase | undefined,
  cache: Cache,
  adapterFor: NonNullable<FulltextDeps["adapter"]>,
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

/** Where the record of a DOI is kept: next to the summaries this module looks up itself, under the DOI, which has no case. */
const doiSummaryKey = (doi: string): string => ownSummaryKey(`doi:${doi.toLowerCase()}`);

/** How long the answer "Europe PMC has no record of this DOI" is remembered, so that repeated calls don't repeat the search. */
const DOI_MISS_TTL_MS = 10 * MINUTE_MS;
/** The DOIs Europe PMC had no record of, per cache, in memory only: a miss is no record to keep for the next process. */
const doiMisses = new WeakMap<Cache, LRUCache<string, true>>();

/**
 * The record of a DOI, from Europe PMC (which holds PubMed's records too; see {@link RecordSource.fetchByDoi}), for the
 * standing of a text fetched by a DOI that no record confirms, and for the abstract of an id that has no other. Kept for
 * the next call under {@link doiSummaryKey}; that Europe PMC has none is remembered for {@link DOI_MISS_TTL_MS}. A failed
 * lookup is no record and is not remembered: callers carry on without. `null` is Europe PMC's answer that it has no record
 * (or the memory of it), `undefined` that it couldn't say: the request failed, or there is no adapter to ask.
 */
async function lookUpByDoi(doi: string, cache: Cache, adapterFor: NonNullable<FulltextDeps["adapter"]>): Promise<Article | null | undefined> {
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

/** The adapters of the registry, loaded on first use so that importing this module stays cheap. */
const defaultAdapter: NonNullable<FulltextDeps["adapter"]> = async (database) => (await import("./adapters/registry.js")).getAdapter(database);

/**
 * What to say with ChinaRxiv's text: it is a machine translation, to check against the original. Nothing for
 * a record whose original is English; a record that couldn't be read counts as translated, as in search.
 */
function translationNote(record: Article | undefined): string | undefined {
  if (record && !record.machineTranslated) return undefined;
  const original = record?.originalUrl ? ` at ${record.originalUrl}` : " (its originalUrl is in the record literature_fetch returns)";
  return `Machine translation into English by ChinaRxiv, a third-party service, not the authors' wording: check numbers and claims against the original${original} before relying on them.`;
}

/** What to say with the abstract of a ChinaXiv or RussiaRxiv record returned in place of its text. */
function abstractNotes(record: Article | undefined): string[] {
  const notes = [translationNote(record)];
  if (record?.machineGeneratedAbstract) notes.push("ChinaRxiv wrote this abstract, not the authors.");
  if (record?.abstractTruncated) notes.push("The abstract is cut at 500 characters, as ChinaRxiv's search shows it: its full record couldn't be read.");
  return notes.filter((n): n is string => n !== undefined);
}

// ─── What the records say about the article's standing ──────────

/**
 * Where the summary this module got from esummary is kept. Not the bare PMID, which search and fetch keep
 * summaries under only after efetch has completed them (pubmed.ts: "a summary is cached only once efetch has
 * succeeded for it"): esummary's has the publication types and the correction links (the NcbiClient parses `pubtype` and
 * `references`) but not the MeSH headings, and under that key, next to an abstract cached by an earlier search, it
 * would keep literature_fetch from ever asking efetch for them.
 */
const ownSummaryKey = (id: string): string => `fulltext:${id}`;

/**
 * PubMed's esummary record of a PMID, or undefined when PubMed has none, kept under {@link ownSummaryKey} and not the
 * bare PMID, for the reason given there. Throws when the request fails.
 */
async function esummaryOf(id: string, cache: Cache, client: NcbiClient): Promise<Article | undefined> {
  const found = (await client.esummary([id])).get(id);
  if (found) cache.setSummary(ownSummaryKey(id), found);
  return found;
}

/**
 * Every record of an id, and of a DOI, that the cache holds, from an earlier search, fetch or lookup. PubMed searches and
 * fetches keep summaries under the bare PMID, with publication types and correction links; Europe PMC's adapter keeps its
 * records under "europepmc:<id>" (whole `core` records, with both) and this module under the bare id (a record it
 * looked up) or {@link ownSummaryKey} (esummary's, with both and no MeSH, or the record of a DOI, see
 * {@link lookUpByDoi}). ChinaXiv and RussiaRxiv records carry neither, and are read where they are fetched. A call
 * with no id of a record's shape (`id` undefined) has none to read under it.
 */
function cachedRecords(cache: Cache, id: string | undefined, doi?: string): Article[] {
  const keys = [...(id ? [id, `europepmc:${id}`, ownSummaryKey(id)] : []), ...(doi ? [doiSummaryKey(doi)] : [])];
  return keys.map((key) => cache.getSummary(key)).filter((r): r is Article => r !== null);
}

/**
 * The promise's value, or undefined when it fails or `ms` pass first. The promise goes on either way: whoever else
 * reads it still gets its answer, and the timer is cleared once it settles.
 */
function within<T>(ms: number, promise: Promise<T>): Promise<T | undefined> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), ms);
    const settle = (value: T | undefined): void => {
      clearTimeout(timer);
      resolve(value);
    };
    promise.then(settle, () => settle(undefined));
  });
}

/** The notes that exist, in order, as one text; undefined when there are none. */
function joinNotes(...notes: (string | undefined)[]): string | undefined {
  const present = notes.filter((n): n is string => Boolean(n));
  return present.length > 0 ? present.join(" ") : undefined;
}

/** The flags that open the warning, in the order it names them, as the warning writes them. */
const STANDING_LABELS: Partial<Record<RecordFlag, string>> = {
  retracted: "RETRACTED",
  notice: "NOTICE",
  "expression-of-concern": "EXPRESSION OF CONCERN",
};

/** Which of the flags the warning opens with (see {@link standingNote}) the records carry, in that order. */
function standingFlags(records: readonly (Article | null | undefined)[]): RecordFlag[] {
  const flags = records.filter((r): r is Article => Boolean(r)).flatMap((record) => classifyDesign(record).flags);
  return (Object.keys(STANDING_LABELS) as RecordFlag[]).filter((flag) => flags.includes(flag));
}

/** The notice kinds a notice record's publication types name, with the grader's NOTICE types (grader.ts). */
const NOTICE_KINDS: readonly [RegExp, string][] = [
  [/retraction/i, "a retraction notice"],
  [/expression of concern/i, "an expression of concern"],
  [/erratum/i, "an erratum"],
];

/**
 * What the records of an article say about its standing, to open the warning: retracted, a notice about another
 * paper, or an expression of concern. It is what the records say and no more: the flags are those of
 * literature_search (classifyDesign), so "retracted" is NLM's "Retracted Publication" type, a "Retraction in"
 * link, or a publisher's "RETRACTED:" title marker. A retraction one record has counts for the paper, as in
 * mergeDuplicate. undefined when no record is known or none is flagged.
 *
 * Whether a record shows a flag depends on what the record has. Checked 2026-11-16: PubMed's esummary for
 * PMID 33247380 has the "Retracted Publication" type and a "Retraction in" reference (to PMID 38512453), while
 * for PMID 27578231 it has no type that marks its expression of concern, only an "Expression of concern in"
 * reference (to PMID 42781840). NcbiClient.esummary reads those references as `corrections` (see ESUMMARY_REFTYPES in
 * pubmed.ts), so both show from esummary alone, with the notice's id. Europe PMC's `core` records have
 * "Retracted Publication" in pubTypeList and the link, with the notice's id, in commentCorrectionList.
 */
function standingNote(records: readonly (Article | null | undefined)[]): string | undefined {
  const graded = records.filter((r): r is Article => Boolean(r)).map((record) => ({ record, flags: classifyDesign(record).flags }));
  const having = (flag: RecordFlag): Article[] => graded.filter((g) => g.flags.includes(flag)).map((g) => g.record);
  /**
   * The notices that the records flagged `flag` link to by `type`, each named once, by database and id, as
   * literature_fetch takes them. A PMID is one notice whichever database's copy of the article names it (a Europe PMC
   * MEDLINE record's id is its PMID), so it is "pubmed <PMID>" and never the copy's own database: which copies are known
   * doesn't change the list. Any other id (a preprint's PPR…, a PMC… id) is the database's own, and is named with it.
   */
  const linked = (flag: RecordFlag, type: CorrectionType): string => {
    const ids = having(flag).flatMap((r) =>
      (r.corrections ?? []).filter((c) => c.type === type && c.id).map((c) => `${/^\d+$/.test(c.id!) ? "pubmed" : (r.database ?? "pubmed")} ${c.id}`),
    );
    const unique = [...new Set(ids)];
    return unique.length > 0 ? ` Linked notice${unique.length > 1 ? "s" : ""}: ${unique.join(", ")} (literature_fetch).` : "";
  };

  const notes: string[] = [];
  if (having("retracted").length > 0) {
    notes.push(`RETRACTED: this record is flagged "retracted" (as in literature_search): do not use its findings as evidence.${linked("retracted", "RetractionIn")}`);
  }
  const notices = having("notice");
  if (notices.length > 0) {
    // The classifier's own view of a record's types: NLM's and a Europe PMC record's article types (JATS "retraction").
    const typesOf = (r: Article): string[] => [...r.publicationTypes, ...(r.articleTypes ?? [])];
    const kinds = NOTICE_KINDS.filter(([kind]) => notices.some((r) => typesOf(r).some((t) => kind.test(t)))).map(([, name]) => name);
    notes.push(`NOTICE: this record is ${kinds.length > 0 ? kinds.join(" and ") : "a notice"} (flag "notice"), not a study: its text is no evidence for a claim.`);
  }
  if (having("expression-of-concern").length > 0) {
    notes.push(`EXPRESSION OF CONCERN: one is linked to this record (flag "expression-of-concern"): read the notice before relying on its findings.${linked("expression-of-concern", "ExpressionOfConcernIn")}`);
  }
  return joinNotes(...notes);
}

/** What efetch returns for a PMID (see NcbiClient.efetch). */
type Efetched = Awaited<ReturnType<NcbiClient["efetch"]>> extends Map<string, infer D> ? D : never;

/**
 * The summary with what efetch adds, as pubmed.ts applies it: efetch is the only source of the correction links (a
 * retraction notice's id, an expression of concern) and MeSH, and is at least as fresh as a summary, so its values
 * replace the summary's.
 */
function withEfetch(article: Article, data: Efetched): Article {
  const { meshHeadings: _mesh, corrections: _corrections, ...rest } = article;
  return {
    ...rest,
    ...(data.publicationTypes?.length ? { publicationTypes: data.publicationTypes } : {}),
    ...(data.meshHeadings?.length ? { meshHeadings: data.meshHeadings } : {}),
    ...(data.corrections?.length ? { corrections: data.corrections } : {}),
  };
}

/**
 * The abstract of `id`, from the cache, the summary, another database's record, or PubMed's efetch. Efetch also
 * names the record's publication types and correction links: `learn` gets the record they complete, which the
 * warning reads, and the summary is cached with them under the bare PMID, where search and fetch keep theirs.
 */
async function resolveAbstract(
  id: string,
  article: Article | null,
  cache: Cache,
  client: NcbiClient,
  record: () => Promise<Article | undefined>,
  learn: (record: Article) => void,
): Promise<string | undefined> {
  // Abstracts are kept under PMIDs only (see pointerKey, which shares their store): any other id is no key to read.
  const cached = isPmid(id) ? cache.getAbstract(id) : null;
  if (cached) return cached;
  if (article?.abstract) return article.abstract;
  // PubMed's efetch knows only PMIDs. Any other id is a record of another database, asked there.
  if (!isPmid(id)) return (await record())?.abstract;
  try {
    const data = (await client.efetch([id])).get(id);
    if (data) {
      // Without a summary (a DOI was given with the PMID) the record is only what efetch says of it, and isn't cached.
      // Nor is a record of Europe PMC's, which the bare PMID's summary, served by search and fetch as PubMed's, must not hold.
      const completed = withEfetch(article ?? { id, title: "", authors: [], journal: "", pubDate: "", publicationTypes: [] }, data);
      if (article && (article.database ?? "pubmed") === "pubmed") cache.setSummary(id, completed);
      learn(completed);
    }
    const abstract = data?.abstract;
    if (abstract) {
      cache.setAbstract(id, abstract);
      return abstract;
    }
  } catch {
    /* best-effort — the fallback is allowed to have no text at all */
  }
  return undefined;
}

/**
 * Europe PMC's record of `id`, asked for again where {@link lookUpRecord} found none. That is the answer of the adapter's
 * `fetch` for a failed request too (it returns no record for a 503, a rate limit, a timeout or a dropped connection), so
 * the lookup goes through `find`, which throws for those. The record, kept as lookUpRecord keeps it; `null` when Europe PMC
 * answered that it has none; `undefined` when it couldn't say: the request failed, or there is no adapter, or none with `find`.
 */
async function findRecord(id: string, cache: Cache, adapterFor: NonNullable<FulltextDeps["adapter"]>): Promise<Article | null | undefined> {
  try {
    const found = await (await adapterFor("europepmc"))?.find?.(id, cache);
    if (found) cache.setSummary(id, found);
    return found;
  } catch {
    return undefined;
  }
}

/**
 * The fallback: the abstract, and why there is no full text, after the article's `standing` when its records
 * give one. A caller reading on from an offset gets no text, since it would take the abstract for the next
 * part of the full text it was reading.
 *
 * The abstract is cut to `maxChars` as a text's first part is (see {@link part}: at a break near the end, `truncated` and
 * `totalChars`, here the abstract's length), but is never paged: a later call with an offset gets no text, so there is no
 * `nextOffset` to read on from, and the warning sends the caller to literature_fetch, which returns the abstract whole.
 */
function noneResult(
  id: string,
  doi: string | undefined,
  abstract: string | undefined,
  offset: number,
  maxChars: number,
  reason: string,
  standing: string | undefined,
): FulltextOutput {
  const shown = abstract && offset === 0 ? part(abstract, 0, maxChars) : undefined;
  const returned =
    offset > 0
      ? `No full text found, so there is no part from offset ${offset}; call without offset for the abstract.`
      : shown?.truncated
        ? `No full text found; returned the abstract only, cut to its first ${shown.fulltext!.length} of ${shown.totalChars} characters to fit maxChars: literature_fetch returns it whole.`
        : abstract
          ? "No full text found; returned the abstract only."
          : "No full text found, and no abstract is available.";
  return {
    id,
    ...(doi ? { doi } : {}),
    source: "none",
    ...(shown ? { fulltext: shown.fulltext, totalChars: shown.totalChars } : {}),
    format: "markdown",
    truncated: shown?.truncated ?? false,
    warning: joinNotes(standing, reason ? `${returned} ${reason}` : returned)!,
  };
}

/** What a location's answer means, completing "<location> …". */
function describeMiss(miss: Miss): string {
  switch (miss.kind) {
    case "status":
      if (miss.status === 401 || miss.status === 402 || miss.status === 403) {
        return `refused access (HTTP ${miss.status}): the article is paywalled, or the site blocks automated clients`;
      }
      if (miss.status === 404 || miss.status === 410) return `has no such page (HTTP ${miss.status})`;
      if (miss.status === 429) return "rate-limited the request (HTTP 429)";
      return `answered HTTP ${miss.status}`;
    case "abstract-only":
      return "showed little beyond the abstract: a paywalled landing page, or a very short article";
    case "no-text":
      return "had no article text to extract";
    case "unreachable":
      return "couldn't be reached";
    case "refused":
      return "was refused for its network address";
  }
}

/** Paywalled, or a landing page: what an institutional proxy can get past. */
const looksPaywalled = (miss: Miss): boolean =>
  miss.kind === "abstract-only" || (miss.kind === "status" && [401, 402, 403].includes(miss.status ?? 0));

/** The fallback's reason: what each source answered, and what the user can do about it. */
function fallbackWarning(ctx: {
  doi: string | undefined;
  pmcid: string | undefined;
  /** Whether the id's record was read. Where there was no DOI to try, that says whether the record has none or couldn't be had. */
  recordRead: boolean;
  /** The record's url, which a browser may open when there was no DOI to try; undefined when it has none. */
  url: string | undefined;
  /** What Unpaywall answered; undefined when there was no DOI to ask about. */
  unpaywall: UnpaywallLookup | undefined;
  /** Whether Unpaywall requests carry the project's shared contact address. */
  unpaywallSharedContact: boolean;
  proxyConfigured: boolean;
  misses: Miss[];
  /** What to say about the abstract being returned (a machine translation, a cut preview), at the end. */
  abstractNotes: string[];
}): string {
  const parts: string[] = [];
  const of = (source: Source): Miss[] => ctx.misses.filter((m) => m.source === source);

  const chinarxiv = of("chinarxiv")[0];
  if (chinarxiv) parts.push(chinarxiv.kind === "no-text" ? "ChinaRxiv has no text for this record." : `ChinaRxiv ${describeMiss(chinarxiv)}.`);

  const europePmc = of("europepmc")[0];
  if (europePmc && ctx.pmcid) {
    parts.push(
      europePmc.kind === "status" && europePmc.status !== 429
        ? `Europe PMC has no open-access full text for ${ctx.pmcid}.`
        : `Europe PMC's full text for ${ctx.pmcid} ${describeMiss(europePmc)}.`,
    );
  }
  const unpaywall = ctx.unpaywall;
  if (unpaywall?.status === "off") {
    parts.push("Open-access copies weren't looked up: Unpaywall is turned off (MED_RESEARCH_UNPAYWALL=0) or has no contact email.");
  } else if (unpaywall?.status === "failed") {
    const status = unpaywall.httpStatus;
    const answer = status === undefined ? "couldn't be reached" : status === 429 ? "rate-limited the lookup (HTTP 429)" : `answered HTTP ${status}`;
    parts.push(`Unpaywall ${answer}, so open-access copies weren't looked up.`);
    // A client error may be about the address, which every installation without its own shares.
    if (ctx.unpaywallSharedContact && status !== undefined && status >= 400 && status < 500) {
      parts.push("The lookup carried the project's shared contact address: set your own in NCBI_EMAIL or MED_RESEARCH_UNPAYWALL_EMAIL.");
    }
  } else if (!ctx.doi) {
    // No DOI, so the routes that go by one never ran: say so, as the other locations are said to have answered. "No DOI" is
    // said only of a record that was read; one that couldn't be read gave no DOI to go by, and may have one.
    const skipped = ctx.proxyConfigured ? "Unpaywall, the proxy and the publisher's site" : "Unpaywall and the publisher's site";
    parts.push(
      ctx.recordRead
        ? `The record has no DOI, so ${skipped} were not tried.${ctx.url ? ` A browser may open ${ctx.url}.` : ""}`
        : `The record couldn't be read, so no DOI was known and ${skipped} were not tried.`,
    );
  } else if (unpaywall) {
    const reasons = [...new Set(of("unpaywall").map(describeMiss))];
    if (reasons.length > 0) {
      parts.push(`None of Unpaywall's open-access copies yielded the text (${reasons.join("; ")}).`);
    } else {
      // "found" with nothing tried: its only copies were PMC's or Europe PMC's, already tried by PMCID or not fetchable.
      parts.push(unpaywall.status === "found" && ctx.pmcid ? "Unpaywall lists no other open-access copy." : "Unpaywall found no open-access copy.");
    }
  }
  const proxy = of("proxy")[0];
  if (proxy) parts.push(`The proxy ${describeMiss(proxy)}; it works only if it lets this machine in without a login.`);
  const direct = of("direct")[0];
  if (direct) {
    if (direct.kind === "status" && direct.host === "doi.org" && (direct.status === 404 || direct.status === 410)) {
      parts.push(`doi.org has no record of DOI ${ctx.doi}: check it.`);
    } else {
      const site = direct.kind === "status" && direct.host && direct.host !== "doi.org" ? `The publisher's site (${direct.host})` : `The publisher's site`;
      parts.push(`${site} ${describeMiss(direct)}.`);
      if (!ctx.proxyConfigured && looksPaywalled(direct)) {
        parts.push("If your institution licenses the journal, MED_RESEARCH_PROXY_PREFIX can reach it through the institution's proxy.");
      }
      parts.push(`A browser may still open https://doi.org/${ctx.doi}.`);
    }
  }
  if (ctx.misses.some((m) => m.kind === "refused")) {
    parts.push(
      "Some locations were refused because their host names resolve to private or reserved network addresses, " +
        "as they do behind a fake-IP DNS proxy (Clash, Surge or sing-box in TUN mode). On a personal machine, set " +
        "MED_RESEARCH_FULLTEXT_ALLOW_PRIVATE=1 to allow them; never on a shared server.",
    );
  }
  parts.push(...ctx.abstractNotes);
  return parts.join(" ");
}

/**
 * The part of a full text from `offset`, at most `maxChars` long. When the text goes on, the part
 * ends after the last paragraph break, line break or space in its final fifth, if there is one, so
 * that it doesn't stop mid-word, and never between the two halves of a surrogate pair; `nextOffset`
 * is where the next part starts. Parts join up to the whole text. Throws INVALID_INPUT for an offset
 * past the end.
 */
function part(
  text: string,
  offset: number,
  maxChars: number,
): Pick<FulltextOutput, "fulltext" | "truncated" | "totalChars" | "nextOffset"> {
  if (offset > 0 && offset >= text.length) {
    throw errors.invalidInput(`offset ${offset} is past the end of the text, which has ${text.length} characters.`);
  }
  const end = offset + maxChars;
  const rest = { fulltext: text.slice(offset), truncated: false, totalChars: text.length };
  if (end >= text.length) return rest;
  const floor = end - Math.floor(maxChars / 5);
  let cut = end;
  for (const breakAt of ["\n\n", "\n", " "]) {
    const at = text.lastIndexOf(breakAt, end - breakAt.length);
    if (at >= floor && at > offset) {
      cut = at + breakAt.length;
      break;
    }
  }
  // A character outside the BMP (𝛼, an emoji) is two code units: keep them in one part.
  if (isHighSurrogate(text.charCodeAt(cut - 1))) cut += cut - 1 > offset ? -1 : 1;
  if (cut >= text.length) return rest;
  return { fulltext: text.slice(offset, cut), truncated: true, totalChars: text.length, nextOffset: cut };
}

// ─── Telling an article from its landing page ───────────────────

/** Sections a publisher's page adds that are never the article: dropped from the text. */
const UNRELATED_SECTION =
  /^(?:similar (?:content|articles)|related (?:content|articles)|recommended articles|more like this|you may also like|people also read|cited by|citing articles)\b/i;
/** Front and back matter: kept in the text, not counted as article body. */
const NOT_BODY_SECTION =
  /^(?:references?|bibliography|literature cited|key ?words?|highlights|metrics|about this article|cite this article|rights and permissions|author information|additional information|ethics declarations|supplementary (?:information|material|data)|footnotes?)\b/i;
const ABSTRACT_SECTION = /^(?:abstract|summary)\b/i;
/** An abstract as a paragraph of its own: "Abstract: …", arXiv's "> Abstract:…", "**Abstract.** …". */
const ABSTRACT_PARAGRAPH = /^(?:>\s*)?(?:\*\*|__)?(?:abstract|summary)(?:\*\*|__)?\s*[:.]/i;

/** A page converted to markdown, and how much of it is article body. */
interface PageText {
  /** The markdown without the unrelated sections. */
  markdown: string;
  /** Visible characters outside the abstract, front and back matter. */
  body: number;
  /** Visible characters of the abstract the page labels, or null when it labels none. */
  abstract: number | null;
}

/** Text as a reader sees it: no link targets, images, emphasis, quote or list markers. */
function visibleText(markdown: string): string {
  return markdown
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s*(?:>\s*)+/, "")
    .replace(/^\s*(?:[-*+]|\d+\.)\s+/, "")
    .replace(/[*_`|]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Split a page's markdown into article body, abstract, and front and back matter
 * (references, keywords, author information, …) by its headings, dropping sections
 * that aren't the article at all (similar or recommended articles, citing articles).
 * A section runs to the next heading of the same or a higher level.
 */
function readPage(markdown: string): PageText {
  const kept: string[] = [];
  let body = 0;
  let abstract: number | null = null;
  /** Level of the unrelated section being dropped. */
  let dropping: number | null = null;
  /** The abstract or front/back-matter section being read. */
  let region: { kind: "abstract" | "matter"; level: number } | null = null;
  for (const line of markdown.split("\n")) {
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      const level = heading[1]!.length;
      const title = visibleText(heading[2]!).replace(/^[\d.]+\s+/, "");
      if (dropping !== null && level <= dropping) dropping = null;
      if (region && level <= region.level) region = null;
      if (dropping === null && UNRELATED_SECTION.test(title)) {
        dropping = level;
      } else if (!region && ABSTRACT_SECTION.test(title)) {
        region = { kind: "abstract", level };
        abstract ??= 0;
      } else if (!region && NOT_BODY_SECTION.test(title)) {
        region = { kind: "matter", level };
      }
      if (dropping === null) kept.push(line);
      continue;
    }
    if (dropping !== null) continue;
    kept.push(line);
    const chars = visibleText(line).length;
    if (region?.kind === "abstract") abstract = (abstract ?? 0) + chars;
    else if (region) continue;
    else if (abstract === null && ABSTRACT_PARAGRAPH.test(line.trim())) abstract = chars;
    else body += chars;
  }
  return { markdown: kept.join("\n").replace(/\n{3,}/g, "\n\n").trim(), body, abstract };
}

/**
 * Whether a page holds the article rather than its landing page: at least
 * {@link MIN_BODY_CHARS} of text besides the abstract and front and back matter.
 * When the page labels no abstract, the known abstract's length is taken off the
 * body; an "Abstract" section longer than any abstract counts as body past
 * {@link MAX_ABSTRACT_CHARS}.
 */
function isArticleBody(page: PageText, knownAbstract: string | undefined): boolean {
  const spill = Math.max(0, (page.abstract ?? 0) - MAX_ABSTRACT_CHARS);
  const unlabeled = page.abstract === null ? (knownAbstract?.length ?? 0) : 0;
  return page.body + spill - unlabeled >= MIN_BODY_CHARS;
}

/** A link to doi.org, with or without its scheme, and with the host's usual prefixes: `https://doi.org/`, `dx.doi.org/`. */
const DOI_LINK = /^(?:https?:\/\/)?(?:dx\.|www\.)?doi\.org\//i;

/**
 * Strip a DOI link or `doi:` prefix and validate the shape; return undefined if it isn't a DOI. A link to doi.org counts
 * with or without its scheme (`doi.org/10.…`, `dx.doi.org/…`, `www.doi.org/…`), and its path is percent-decoded, so that
 * `https://doi.org/10.1371%2Fjournal.pmed.0020124` is the DOI 10.1371/journal.pmed.0020124. A bare DOI is not decoded: a
 * `%` in it is its own, and `10.1371%2Fjournal…` has no slash to be one. Any other URL (a record's `url` or
 * `originalUrl`, which a model once passed as `doi`) is no DOI and is not altered into one: it yields undefined, and
 * {@link fetchFulltext} names it when the id can't be resolved without it. A period, comma or
 * semicolon at the end is dropped: a DOI copied out of a sentence ("…journal.pmed.0020124.") carries the sentence's
 * punctuation, which makes it another DOI to doi.org ("10.1371/journal.pmed.0020124." is a 404 there, and finds no
 * record in Europe PMC's DOI search; checked 2026-11-27), so the call would end with the abstract.
 */
function normalizeDoi(doi: string | undefined): string | undefined {
  if (!doi) return undefined;
  let d = doi.trim();
  if (DOI_LINK.test(d)) {
    d = d.replace(DOI_LINK, "");
    try {
      d = decodeURIComponent(d);
    } catch {
      // A malformed escape ("%E0%A4%A") makes no DOI.
      return undefined;
    }
  }
  d = d
    .replace(/^doi:\s*/i, "")
    .trim()
    .replace(/[.,;]+$/, "");
  return /^10\.\d{4,9}\/\S+$/.test(d) ? d : undefined;
}

const isHighSurrogate = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;

/** $MED_RESEARCH_FULLTEXT_MAX_CHARS, a whole number of characters, 1 or more; undefined for anything else. */
function envMaxChars(): number | undefined {
  const raw = process.env.MED_RESEARCH_FULLTEXT_MAX_CHARS?.trim();
  if (!raw) return undefined;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 ? n : undefined;
}

// ─── Default (network + library) implementations ────────────────

/** Kept as one function so fetchPublic reuses a single agent for it. */
const allowAnyAddress = (): boolean => true;

async function defaultFetchUrl(url: string, timeoutMs: number): Promise<FetchedResource> {
  const res = await fetchPublic(url, {
    timeoutMs,
    // Personal machines behind fake-IP DNS proxies or split-horizon DNS may opt out of the address check.
    ...(process.env.MED_RESEARCH_FULLTEXT_ALLOW_PRIVATE === "1" ? { isAllowedAddress: allowAnyAddress } : {}),
    headers: {
      "User-Agent": USER_AGENT,
      Accept: "text/html,application/xhtml+xml,application/pdf,*/*",
    },
  });
  const { ok, status, contentType, finalUrl } = res;
  // Content-type wins over the URL extension: publishers routinely serve an
  // HTML paywall/anti-bot page from a `…/pdf` URL, and feeding that to the PDF
  // parser only produces garbage. Only fall back to the extension when the
  // server didn't declare HTML.
  const isHtml = contentType.includes("text/html") || contentType.includes("application/xhtml");
  const isPdf = contentType.includes("application/pdf") || (!isHtml && /\.pdf($|\?)/i.test(finalUrl));
  if (isPdf) return { ok, status, contentType, finalUrl, bytes: res.body };
  // UTF-8, as Response.text() decodes.
  return { ok, status, contentType, finalUrl, text: new TextDecoder().decode(res.body) };
}

/**
 * Reduce an HTML page to its main content as markdown (Readability → turndown).
 * Exported for the benchmark's web baseline so both conditions extract pages
 * the same way; not part of the package's public `core` API.
 */
export async function defaultHtmlToMarkdown(html: string, url: string): Promise<string> {
  const { JSDOM } = await import("jsdom");
  const { Readability } = await import("@mozilla/readability");
  const Turndown = (await import("turndown")).default;

  const dom = new JSDOM(html, { url });
  let contentHtml: string;
  try {
    const article = new Readability(dom.window.document).parse();
    contentHtml = article?.content ?? dom.window.document.body?.innerHTML ?? html;
  } catch {
    // Readability throws on some malformed documents — fall back to the raw body.
    contentHtml = dom.window.document.body?.innerHTML ?? html;
  }
  const turndown = new Turndown({ headingStyle: "atx", codeBlockStyle: "fenced" });
  return turndown.turndown(contentHtml).trim();
}

/**
 * Convert a JATS XML article (as Europe PMC's full-text API returns it) to
 * markdown: title, abstract, then the body's sections as headings, paragraphs,
 * lists, tables (row by row), formulas (one readable form each), figure
 * captions and scanned-article OCR text. Reference lists are left out, and so
 * are sections that would print nothing but their heading.
 *
 * Returns "" when the body holds less than {@link MIN_FULLTEXT_CHARS}: an
 * article Europe PMC has only as an abstract must not pass for full text.
 */
export async function defaultJatsToMarkdown(xml: string): Promise<string> {
  const { JSDOM } = await import("jsdom");
  const doc = new JSDOM(xml, { contentType: "text/xml" }).window.document;
  const squash = (text: string): string => text.replace(/\s+/g, " ").trim();
  const child = (el: Element, name: string): Element | undefined => [...el.children].find((c) => c.localName === name);

  /** TeX source without the LaTeX document wrapper PMC puts around it. */
  const tex = (el: Element): string => {
    const source = el.textContent ?? "";
    return (/\\begin\{document\}([\s\S]*?)\\end\{document\}/.exec(source)?.[1] ?? source).trim();
  };
  /** Text of inline content, with each formula in one form (TeX if present, else MathML text). */
  const inline = (node: Node): string => {
    if (node.nodeType === 3) return node.nodeValue ?? "";
    if (node.nodeType !== 1) return "";
    const el = node as Element;
    switch (el.localName) {
      case "alternatives": {
        const preferred = child(el, "tex-math") ?? child(el, "math");
        return preferred ? inline(preferred) : "";
      }
      case "tex-math":
        return ` ${tex(el)} `;
      case "graphic":
      case "inline-graphic":
        return "";
      default:
        return [...el.childNodes].map(inline).join("");
    }
  };
  /** "*Table 1. Caption*", without doubling a label's own period. */
  const caption = (el: Element): string => {
    const label = child(el, "label");
    const text = child(el, "caption");
    const parts = [label ? squash(inline(label)).replace(/[.:]$/, "") : "", text ? squash(inline(text)) : ""].filter(Boolean);
    return parts.length > 0 ? `*${parts.join(". ")}*` : "";
  };

  /** Block-level elements: a paragraph that contains one is split around it. */
  const BLOCKS = new Set(["sec", "p", "list", "table-wrap", "fig", "disp-formula", "preformat", "boxed-text", "disp-quote"]);
  const render = (el: Element, depth: number, out: string[]): void => {
    switch (el.localName) {
      case "sec": {
        // Europe PMC wraps the reference list in a section of its own, titled "References".
        if (el.getAttribute("sec-type") === "ref-list") return;
        const heading = child(el, "title");
        const content: string[] = [];
        for (const c of el.children) if (c !== heading) render(c, depth + 1, content);
        // A heading over nothing, such as "Supplementary Materials" over files, is left out.
        if (content.length === 0) return;
        if (heading) out.push(`${"#".repeat(Math.min(depth, 6))} ${squash(inline(heading))}`);
        out.push(...content);
        return;
      }
      case "title":
      case "label":
      case "caption":
        return; // printed by their parent
      case "p": {
        let buffer = "";
        const flush = (): void => {
          if (squash(buffer)) out.push(squash(buffer));
          buffer = "";
        };
        for (const node of el.childNodes) {
          if (node.nodeType === 1 && BLOCKS.has((node as Element).localName)) {
            flush();
            render(node as Element, depth, out);
          } else {
            buffer += inline(node);
          }
        }
        flush();
        return;
      }
      case "list":
        for (const item of el.children) if (item.localName === "list-item") out.push(`- ${squash(inline(item))}`);
        return;
      case "table-wrap": {
        const head = caption(el);
        if (head) out.push(head);
        for (const table of el.querySelectorAll("table")) {
          const rows = [...table.querySelectorAll("tr")].map((tr) =>
            [...tr.children].filter((c) => c.localName === "td" || c.localName === "th").map((c) => squash(inline(c)).replace(/\|/g, "\\|")),
          );
          if (rows.length === 0) continue;
          const lines = rows.map((cells) => `| ${cells.join(" | ")} |`);
          lines.splice(1, 0, `|${" --- |".repeat(Math.max(1, rows[0]!.length))}`);
          out.push(lines.join("\n"));
        }
        const foot = child(el, "table-wrap-foot");
        if (foot && squash(inline(foot))) out.push(squash(inline(foot)));
        return;
      }
      case "fig": {
        const head = caption(el);
        if (head) out.push(head);
        return;
      }
      case "disp-formula":
        if (squash(inline(el))) out.push(squash(inline(el)));
        return;
      case "preformat": {
        // Scanned articles carry their OCR text here (preformat-type="pmc-ocr-text").
        const text = (el.textContent ?? "").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
        if (text) out.push(text);
        return;
      }
      default:
        for (const c of el.children) render(c, depth, out);
    }
  };

  const front: string[] = [];
  const title = doc.querySelector("article-meta article-title");
  if (title) front.push(`# ${squash(inline(title))}`);
  // One heading over all of the article's abstracts: PLOS essays have two, the summary and a one-sentence teaser
  // (`abstract-type="toc"`), and each used to print its own "## Abstract". A later abstract is set off by a heading
  // one level below, like a section of a structured abstract: its own title (PLOS Genetics' "Author Summary"), or
  // "Additional abstract" for one without a title. Without it, the teaser of PMC9857512 would read as the last
  // section ("Meaning") of the Key Points before it.
  const abstracts: string[] = [];
  for (const abstract of doc.querySelectorAll("article-meta abstract")) {
    const content: string[] = [];
    for (const c of abstract.children) render(c, 3, content);
    if (content.length === 0 && squash(inline(abstract))) content.push(squash(inline(abstract)));
    if (content.length === 0) continue;
    const heading = child(abstract, "title");
    if (abstracts.length > 0) abstracts.push(`### ${(heading && squash(inline(heading))) || "Additional abstract"}`);
    abstracts.push(...content);
  }
  if (abstracts.length > 0) front.push("## Abstract", ...abstracts);

  const body: string[] = [];
  const bodyEl = doc.querySelector("body");
  if (bodyEl) render(bodyEl, 2, body);
  if (body.join("\n\n").length < MIN_FULLTEXT_CHARS) return "";
  return [...front, ...body].filter(Boolean).join("\n\n");
}

/**
 * pdf.js's worker as a data URL, inlined by the .mcpb build (scripts/build-mcpb.mjs) only. A bundle
 * can't load the worker from its own file, nor the native @napi-rs/canvas that pdf-parse uses to
 * provide DOMMatrix, which pdf.js needs even to extract text.
 */
declare const __MED_RESEARCH_PDF_WORKER__: string | undefined;

/** The 2D subset of DOMMatrix that pdf.js's text extraction touches. */
function installDomMatrix(): void {
  if (typeof (globalThis as { DOMMatrix?: unknown }).DOMMatrix !== "undefined") return;
  class DOMMatrix {
    a = 1;
    b = 0;
    c = 0;
    d = 1;
    e = 0;
    f = 0;
    constructor(init?: number[]) {
      if (Array.isArray(init) && init.length === 6) [this.a, this.b, this.c, this.d, this.e, this.f] = init as [number, number, number, number, number, number];
    }
    multiplySelf(o: DOMMatrix): this {
      const { a, b, c, d, e, f } = this;
      [this.a, this.b, this.c, this.d] = [a * o.a + c * o.b, b * o.a + d * o.b, a * o.c + c * o.d, b * o.c + d * o.d];
      [this.e, this.f] = [a * o.e + c * o.f + e, b * o.e + d * o.f + f];
      return this;
    }
    preMultiplySelf(o: DOMMatrix): this {
      const product = new DOMMatrix([o.a, o.b, o.c, o.d, o.e, o.f]).multiplySelf(this);
      [this.a, this.b, this.c, this.d, this.e, this.f] = [product.a, product.b, product.c, product.d, product.e, product.f];
      return this;
    }
    translate(x = 0, y = 0): DOMMatrix {
      return new DOMMatrix([this.a, this.b, this.c, this.d, this.e, this.f]).multiplySelf(new DOMMatrix([1, 0, 0, 1, x, y]));
    }
    scale(x = 1, y = x): DOMMatrix {
      return new DOMMatrix([this.a, this.b, this.c, this.d, this.e, this.f]).multiplySelf(new DOMMatrix([x, 0, 0, y, 0, 0]));
    }
    invertSelf(): this {
      const { a, b, c, d, e, f } = this;
      const det = a * d - b * c;
      [this.a, this.b, this.c, this.d] = [d / det, -b / det, -c / det, a / det];
      [this.e, this.f] = [(c * f - d * e) / det, (b * e - a * f) / det];
      return this;
    }
  }
  (globalThis as { DOMMatrix?: unknown }).DOMMatrix = DOMMatrix;
}

/** Extract plain text from PDF bytes. Exported for the benchmark's web baseline, like `defaultHtmlToMarkdown`. */
export async function defaultPdfToText(bytes: Uint8Array): Promise<string> {
  const bundledWorker = typeof __MED_RESEARCH_PDF_WORKER__ !== "undefined" ? __MED_RESEARCH_PDF_WORKER__ : undefined;
  if (bundledWorker) installDomMatrix();
  const { PDFParse } = await import("pdf-parse");
  if (bundledWorker) PDFParse.setWorker(bundledWorker);
  const parser = new PDFParse({ data: bytes });
  const result = await parser.getText();
  await parser.destroy();
  return (result.text ?? "").trim();
}
