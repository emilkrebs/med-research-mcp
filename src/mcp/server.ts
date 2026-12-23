/**
 * MCP server construction for med-research-mcp.
 *
 * `createServer()` builds a fully wired McpServer — cache, NCBI client, the
 * shared-client PubMed adapter, the three literature_* tools and the two trials_*
 * tools — without touching stdio, env warnings or process signals. `index.ts` is the CLI that
 * connects it to stdio; the benchmark connects it to an in-memory transport.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
  adaptersFor,
  ClinicalTrialsClient,
  createCache,
  fetchFulltext,
  fetchLiterature,
  fetchTrials,
  getAdapter,
  isMedResearchError,
  LRUBackend,
  NcbiClient,
  PROJECT_CONTACT_EMAIL,
  PubMedAdapter,
  searchLiterature,
  searchTrials,
  STUDY_TYPES,
  TRIAL_STATUSES,
  TRIAL_TYPES,
  type Cache,
  type CacheBackend,
  type DatabaseAdapter,
  UnpaywallClient,
} from "../core/index.js";
import { EMPTY_DATABASE_LIST_MESSAGE } from "../core/adapters/registry.js";
import { withDeadline } from "../core/request.js";
import { envSetting, packageVersion } from "../core/version.js";
import { printedResult } from "./output.js";

/** Re-exported for the HTTP entry and tests, which import it from here. */
export { packageVersion };

function formatError(payload: { code: string; message: string; recoverable?: boolean }): string {
  const recoverable = payload.recoverable === true ? "yes" : "no";
  return `Error: ${payload.message} (${payload.code})\n\nDetails:\n${JSON.stringify(payload, null, 2)}\n\nRecoverable: ${recoverable}`;
}

/**
 * The startup warning for an installation without its own contact email, whose PubMed (and
 * Unpaywall) requests carry the project's address; undefined when NCBI_EMAIL is set.
 */
export function contactEmailWarning(): string | undefined {
  if (envSetting("NCBI_EMAIL")) return undefined;
  const services = new UnpaywallClient().sharedContact ? "PubMed and Unpaywall" : "PubMed";
  return `[med-research-mcp] NCBI_EMAIL is not set, so ${services} requests carry the project's contact address (${PROJECT_CONTACT_EMAIL}). Set your own so NCBI can reach you directly before blocking an IP that exceeds its limits.`;
}

/** Cache from the MED_RESEARCH_CACHE_* env vars; falls back to in-memory if the backend is unavailable. */
export function buildCache(): Cache {
  // `||` so an empty variable (as in .env.example) means the default, not an unknown backend.
  const backend = (process.env.MED_RESEARCH_CACHE_BACKEND?.trim() || "memory") as CacheBackend;
  try {
    return createCache({
      backend,
      ...(process.env.MED_RESEARCH_CACHE_PATH ? { path: process.env.MED_RESEARCH_CACHE_PATH } : {}),
    });
  } catch (err) {
    console.error(
      `[med-research-mcp] ${err instanceof Error ? err.message : String(err)} — using in-memory cache.`,
    );
    return new LRUBackend();
  }
}

// Shared pieces of the tools' input schemas.
const DATABASES = ["pubmed", "europepmc", "chinaxiv", "russiarxiv"] as const;
const DATABASE_OR_ALL = z.enum([...DATABASES, "all"]);

/** A date as PubMed reads it; the other adapters expand a year or month to its first or last day. */
const isoDate = z.string().regex(/^\d{4}(?:[-/]\d{1,2}(?:[-/]\d{1,2})?)?$/, "Use YYYY-MM-DD, YYYY-MM or YYYY.");

/** Every tool only reads, from third-party databases: the annotations all of them carry. */
const READ_ONLY_ANNOTATIONS = { readOnlyHint: true, openWorldHint: true } as const;

export interface CreateServerOptions {
  /** Cache shared by the server's tools. Defaults to the env-configured cache (MED_RESEARCH_CACHE_*). */
  cache?: Cache;
  /** NCBI client shared by the server's tools. Defaults to a new client. */
  ncbi?: NcbiClient;
  /** Unpaywall client for literature_fulltext; sharing one reuses its answers. Defaults to a new client. */
  unpaywall?: UnpaywallClient;
  /** ClinicalTrials.gov client of the trials_* tools; sharing one paces all their requests. Defaults to a new client. */
  trials?: ClinicalTrialsClient;
  /**
   * Time in ms a literature_search, literature_fetch or trials_* call's database requests get, retries and
   * waiting in a client's queue included (see ../core/request.ts). None by default; the HTTP server sets
   * one, to answer before a gateway gives up. literature_fulltext has none: its pages are fetched with
   * their own timeout, and a cut-off abstract lookup would leave its fallback without the abstract.
   */
  callBudgetMs?: number;
}

/** What the tools share, built once per server by {@link sharedDependencies}. */
interface ToolDeps {
  cache: Cache;
  ncbi: NcbiClient;
  unpaywall: UnpaywallClient;
  trials: ClinicalTrialsClient;
  /** PubMed adapter over `ncbi`, used in place of the registry's own (which would make a second client). */
  ncbiAdapter: PubMedAdapter;
  /** See {@link CreateServerOptions.callBudgetMs}. */
  callBudgetMs?: number;
}

/** The shared state of one server; every call returns independent instances. */
function sharedDependencies(options: CreateServerOptions): ToolDeps {
  // One cache shared across tool calls for the life of the server.
  const cache = options.cache ?? buildCache();

  // One NCBI client shared across tool calls — its rate limiter serializes and
  // spaces *every* request so concurrent tool calls don't blow past NCBI's limit.
  const ncbi = options.ncbi ?? new NcbiClient();
  const unpaywall = options.unpaywall ?? new UnpaywallClient({ tool: ncbi.tool });

  // NCBI adapter bound to the shared NcbiClient so all literature_* tools reuse
  // the same rate limiter (the registry's default adapter would otherwise create
  // a second client).
  return {
    cache,
    ncbi,
    unpaywall,
    trials: options.trials ?? new ClinicalTrialsClient(),
    ncbiAdapter: new PubMedAdapter(ncbi),
    callBudgetMs: options.callBudgetMs,
  };
}

/** Adapters for a search, with the shared-client PubMed adapter swapped in. Throws INVALID_INPUT for an unknown id. */
function resolveAdapters(deps: ToolDeps, database?: string | string[]): DatabaseAdapter[] {
  return adaptersFor(database).map((a) => (a.id === "pubmed" ? deps.ncbiAdapter : a));
}

/** Single adapter for a fetch, with the shared-client PubMed adapter swapped in. */
function resolveAdapter(deps: ToolDeps, database: string): DatabaseAdapter | undefined {
  const adapter = getAdapter(database);
  return adapter?.id === "pubmed" ? deps.ncbiAdapter : adapter;
}

/** A tool call's work, within the call budget when there is one. */
function budgeted<T>(deps: ToolDeps, call: () => Promise<T>): Promise<T> {
  return deps.callBudgetMs === undefined ? call() : withDeadline(deps.callBudgetMs, call);
}

/** A successful result: the payload as JSON text. */
function jsonResult(payload: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] };
}

/** A failed result: the error's own payload, or an UNKNOWN one for anything else, as an error. */
function errorResult(err: unknown): CallToolResult {
  const payload = isMedResearchError(err)
    ? err.toJSON()
    : { code: "UNKNOWN", message: err instanceof Error ? err.message : String(err), recoverable: false };
  return {
    isError: true,
    content: [{ type: "text", text: formatError(payload) }],
  };
}

/**
 * A tool call's result: `work` runs, `present` shapes its value (search and fetch print each article's
 * id first), and a throw from either step becomes the error result.
 */
async function toolResult<T>(work: () => Promise<T>, present: (value: T) => unknown = (value) => value): Promise<CallToolResult> {
  try {
    return jsonResult(present(await work()));
  } catch (err) {
    return errorResult(err);
  }
}

/**
 * Build a new MCP server with its own cache, NCBI client and PubMed adapter.
 * Every call returns independent instances.
 */
export function createServer(options: CreateServerOptions = {}): McpServer {
  const deps = sharedDependencies(options);
  const server = new McpServer({ name: "med-research-mcp", version: packageVersion() });
  registerSearchTool(server, deps);
  registerFetchTool(server, deps);
  registerFulltextTool(server, deps);
  registerTrialSearchTool(server, deps);
  registerTrialFetchTool(server, deps);
  return server;
}

// ─── literature_search ──────────────────────────────────────────

// Facts the descriptions below rest on, all checked 2026-11-16:
// - russiarxiv: the ChinaRxiv API counts 25,456 records for source=russiarxiv, from five journals: Doklady
//   Akademii Nauk SSSR 14,915, Izvestiya Tomskogo Politekhnicheskogo Instituta 7,228, Uspekhi Fizicheskikh Nauk 2,733,
//   Differentsial'nye Uravneniya 481 and Gigiena i Sanitariya 99 (/api/v1/publications). By subject, Mathematics 5,847,
//   Chemistry 4,600, Physics 2,226. Word counts (q=): sleep 0, rhodiola 0, eleutherococcus 0, cancer 1, rat 2,
//   patients 5, therapy 7, disease 9, clinical 11, blood 14, water 1,381.
// - Europe PMC matches a plain query against full text: for "melatonin sleep elderly" 5,719 hits, 250 with TITLE_ABS: on
//   each word, and PMC13329461, with none of the three in its title or abstract, matches through BODY:. TITLE_ABS:word
//   is exactly TITLE:word OR ABSTRACT:word (38,133 hits for one word, none in either difference). A tag covers the next
//   word only: TITLE:melatonin sleep is TITLE:melatonin AND sleep (5,345), TITLE:(melatonin sleep) both in the title
//   (1,302). SRC:PPR keeps preprints (melatonin 1,079 of 90,398; SRC:MED 85,634). Field names are listed by the API's
//   /fields; europepmc.org's own help pages answered 403 (Cloudflare) from here, so the syntax is as the API behaves.
// - PubMed reads that syntax as words: esearch turned TITLE:melatonin into "title"[All Fields] AND melatonin (77 hits,
//   not 25,414 title hits) and SRC:PPR into "SRC"[All Fields] AND ("plan pract res"[Journal] OR … OR "ppr"[All Fields]),
//   0 hits. So Europe PMC's own syntax is for a search of europepmc alone; with pubmed in it, it empties that half.
// - Europe PMC reads PubMed tags since toEuropePmcQuery (europepmc-query.ts; the counts of each tag are in the comment of `translateForEuropePmc`). Bare words
//   `tirzepatide apnea` find 1,560 records there; tirzepatide[tiab] AND apnea[tiab] is sent as TITLE_ABS:tirzepatide AND
//   TITLE_ABS:apnea, 142 (PubMed: 144). Translated: [tiab] [ti] [au] [pt] [ta] [la] [dp] [pmid]. Removed: every other tag, [mh]
//   among them ("Sleep Apnea Syndromes"[mh] 50,220 records in PubMed, KW:"Sleep Apnea Syndromes" 17,963: Europe PMC has no
//   MeSH field and does not explode a heading). A tag after several unquoted words is removed too: PubMed searches them as a
//   phrase only if its phrase index holds it (`sleep apnea[tiab]` is the phrase, `creatine cognition[tiab]` is creatine
//   mapped to MeSH AND "cognition"[Title/Abstract]), hence the advice to quote a phrase. The ChinaRxiv adapter sends words only.
//   A tag it removes gets a warning of its own in the result (translateForEuropePmc, droppedTagWarnings).
// - chinaxiv and russiarxiv match a query against ChinaRxiv's English text, checked 2026-11-28: on chinaxiv 糖尿病, 糖尿病 二甲双胍, 中国,
//   ダイエット and 당뇨병 found 0 records and diabetes 292; on russiarxiv диабет and вода found 0 and water 1,381. The warning
//   for such a query is in search/warnings.ts, and the query is not translated.
// - Europe PMC reads a hyphen as a space (checked 2026-11-28): TB-500 finds 87,494 records, `TB AND 500` 87,496 and "TB-500" 121;
//   SS-31 375,947 and `SS 31` 375,957. A name with no hyphen finds the same quoted or not (SGLT2 51,726, BRCA1 96,010, KPV 574).
//   Hence the advice to quote a name with a hyphen; a search of pubmed and europepmc warns when europepmc's total is 20 or more
//   times PubMed's and the query has such a name unquoted and none of Europe PMC's own syntax (inflatedTotalWarning, search/warnings.ts).
// - Size: for four generic queries, ten PubMed results came to 25,115-28,106 characters of JSON (PubMed's own answers run
//   through searchLiterature), 12,760-13,330 with abstractMaxChars 600 and 6,577-7,154 with 0. The abstract text alone
//   was 18,404-21,545 characters, about 2,000 per record.

const literatureSearchShape = {
  query: z
    .string()
    .trim()
    .min(1, "The query is empty.")
    .describe(
      "Search query: 2-5 keywords, not a sentence. Every word is required (ANDed), so extra words narrow it. " +
        "On 0 results a warning names the word whose removal gives hits; retry without it before " +
        "concluding that no evidence exists. Upper-case OR joins alternatives on pubmed and europepmc; chinaxiv and " +
        "russiarxiv read it as a word. " +
        "PubMed field tags apply on pubmed. europepmc reads [tiab] [ti] [au] [pt] [ta] [la] [dp] [pmid] (quote a phrase " +
        'before its tag: "sleep apnea"[tiab]) and drops other tags such as [mh], keeping the words they tag; chinaxiv ' +
        "and russiarxiv ignore tags. On europepmc alone, SRC:PPR keeps preprints. " +
        'Quote hyphenated names ("TB-500"): europepmc splits them. ' +
        "The query is sent to third-party databases: never include names, dates of birth, record numbers or other details that " +
        "identify a person; describe the condition or intervention instead.",
    ),
  database: z
    .union([DATABASE_OR_ALL, z.array(DATABASE_OR_ALL).min(1, EMPTY_DATABASE_LIST_MESSAGE)], {
      error: `Unknown database. Use ${DATABASES.join(", ")} or "all" (lower case), or a list of them.`,
    })
    .optional()
    .describe(
      'Database(s) to search: a single id, an array of ids, or "all". Default "pubmed". ' +
        "Options: pubmed, europepmc (PubMed's records plus preprints and other sources; it searches full text, so " +
        "papers that only mention the words match too), chinaxiv (Chinese preprints) and russiarxiv " +
        "(Soviet-era papers, mostly mathematics, physics and chemistry; almost no medicine), both via ChinaRxiv, a " +
        "third-party service that machine-translates them into English. chinaxiv and russiarxiv are searched in that " +
        "English text, so query them in English: a query in Chinese, Japanese, Korean or Russian finds nothing there.",
    ),
  maxResults: z
    .number()
    .int()
    .min(1)
    .max(50)
    .optional()
    .describe(
      "Records per database and page: with several databases a page holds up to maxResults from each. Default 10, max 50.",
    ),
  abstractMaxChars: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe(
      "Cut abstracts to at most this many characters, at a word boundary (mid-word if the first word is too long), " +
        "ending in … and abstractTruncated true; 0 leaves them out. Default: whole abstracts. A page of 10 full " +
        "abstracts is roughly 20,000-30,000 characters (600 halves it), so set one when searching several databases. " +
        "literature_fetch returns the whole abstract.",
    ),
  page: z
    .number()
    .int()
    .min(1)
    .max(10_000)
    .optional()
    .describe(
      "Page of results, from 1 (default): page 2 holds each database's next maxResults records. Ask for the nextPage " +
        "a result gives to read past the first page, with the same maxResults (another one shifts the pages, repeating or " +
        "skipping records); each page is merged and sorted on its own. Paging reaches only " +
        "each database's first 10,000 records of a search, and a page starting past them is refused: narrow the query instead.",
    ),
  minDesignTier: z
    .number()
    .min(0)
    .max(5)
    .optional()
    .describe(
      "Drop results below this design tier (0-5; 4 = RCTs). No design gets tier 3, and only network meta-analyses get 5, " +
        "so 3 acts like 4 and 5 keeps little. Results with designTier null — unclassified records and all other " +
        "meta-analyses/systematic reviews — are left out too: the query is narrowed like studyTypes, so they are never " +
        "fetched, and a warning says so. To keep reviews and trials, use studyTypes instead.",
    ),
  studyTypes: z
    .array(z.enum(STUDY_TYPES))
    .optional()
    .describe(
      "Keep only these study types. PubMed and Europe PMC are queried for their publication types, so a page holds " +
        "matching records, short only of those classified as another type (a meta-analysis also tagged as a trial); " +
        "a short page comes with a warning, and total and nextPage count the records before the filter. " +
        "chinaxiv and russiarxiv, whose records are all unknown, are skipped unless unknown is asked for. cohort, case-control, " +
        "cross-sectional and in-vitro are never assigned from metadata (tagged observational studies come back as " +
        "observational), so filtering on them returns nothing. animal-study comes only from veterinary publication types; " +
        "laboratory animal studies are not labeled with it but flagged animals-not-humans.",
    ),
  dateRange: z
    .object({ from: isoDate.optional(), to: isoDate.optional() })
    .optional()
    .describe(
      "Publication date filter: YYYY-MM-DD, YYYY-MM or YYYY (a year or month covers all of it); from or to alone leaves " +
        "the other end open. On pubmed and europepmc it matches the electronic publication date too, so a record " +
        "published online within the range can show a later pubDate; see its epubDate.",
    ),
  sort: z
    .enum(["relevance", "date"])
    .optional()
    .describe(
      'Default "relevance": each database\'s relevance order, re-sorted by design tier, with null tiers after tier 2. ' +
        '"date": newest first by first publication (the earlier of pubDate and epubDate). chinaxiv and russiarxiv ' +
        "ignore it: they still return their most relevant records, which are only put in date order within the page.",
    ),
  language: z
    .string()
    .optional()
    .describe(
      'Content language (ISO 639-1; others are refused). Only "ru" acts: chinaxiv then searches the Russian ' +
        'collection (same as database "russiarxiv"). Other codes warn; on pubmed and europepmc use a [la] tag in the query.',
    ),
};

/** Registers literature_search, which searches the databases and labels each result with its study design. */
function registerSearchTool(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    "literature_search",
    {
      title: "Search scientific literature (multi-database)",
      description:
        "Search PubMed, Europe PMC, ChinaXiv and RussiaRxiv; each result has its study design. " +
        "studyType comes only from NLM PublicationType tags (PubMed, Europe PMC; assigned by NLM's automated indexing, " +
        "with human review of some records). Records with none naming a design are 'unknown', designTier null. " +
        "designTier (0-5) ranks the design for 'does this intervention help?' by the OCEBM 2011 levels; it is not an " +
        "appraisal. A meta-analysis or systematic review ranks with the studies it pooled, which tags don't say, so " +
        "its designTier is null unless tagged Network Meta-Analysis (5). For a null tier, read the abstract for " +
        "the design or for what a review pooled. flags marks retracted, notice, " +
        "protocol and editorial records (designTier 0), and warns of an expression of concern, an erratum (corrected), " +
        "a newer version (updated; for a preprint, its published article, id in corrections), animals-not-humans indexing, " +
        "preprints, letters, machine-translated text and machine-generated abstracts (chinaxiv, russiarxiv: check originalUrl " +
        "before relying on a number). " +
        "id is the database's own id; pmid is set only for a PMID: cite any other (PPR…, CBA:…, chinaxiv-…, ru-…) " +
        "by id with the database, or by doi/url. Results are merged, de-duplicated by DOI or PMID and sorted, a page at a time: " +
        "when nextPage is set, more follow; a record held by two databases counts twice in total. " +
        "Use literature_fetch for full metadata of given ids, literature_fulltext for the body.",
      // Strict, so a misnamed key (e.g. `databases`) errors instead of being stripped and silently searching PubMed.
      inputSchema: z.object(literatureSearchShape).strict(),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    (args) =>
      toolResult(
        () => budgeted(deps, () => searchLiterature(args, deps.cache, resolveAdapters(deps, args.database))),
        printedResult,
      ),
  );
}

// ─── literature_fetch ───────────────────────────────────────────

const literatureFetchShape = {
  ids: z
    .array(z.string().trim().min(1, "An id can't be empty."))
    .min(1)
    .max(50)
    .describe(
      "Database-specific ids to fetch, each a literature_search result's id: PMIDs for pubmed; PMIDs, PMCIDs or prefixed ids (e.g. CBA:644599, PPR… preprints) for europepmc; " +
        "the ids literature_search returned for chinaxiv and russiarxiv.",
    ),
  database: z.enum(DATABASES).describe(`Which database the ids belong to: ${DATABASES.join(", ")}.`),
};

/** Registers literature_fetch, which returns full metadata and the whole abstract for given ids. */
function registerFetchTool(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    "literature_fetch",
    {
      title: "Fetch scientific articles (multi-database)",
      description:
        "Fetch full metadata and the whole abstract for one or more ids from a specific database. Each article is " +
        "graded as in literature_search (studyType, designTier, flags) and, for pubmed and europepmc, carries MeSH " +
        "headings and retraction/correction links. Ids that could not be fetched are listed in missing. " +
        "Use after literature_search to drill into specific papers.",
      // Strict, like literature_search: a misnamed key errors instead of being stripped.
      inputSchema: z.object(literatureFetchShape).strict(),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    (args) =>
      toolResult(
        () =>
          budgeted(deps, () =>
            fetchLiterature({ ids: args.ids, database: args.database }, deps.cache, resolveAdapter(deps, args.database)),
          ),
        printedResult,
      ),
  );
}

// ─── literature_fulltext ────────────────────────────────────────

const literatureFulltextShape = {
  id: z
    .string()
    .describe(
      "A literature_search result's id: a PMID (or PMID:…, MED:…), a PMCID (PMC…, a record's pmcid), an id of Europe PMC " +
        "(PPR…, CBA:… with its prefix, IND…) or a chinaxiv or russiarxiv id (chinaxiv-…, ru-…). Each works alone; doi is for " +
        "any other id.",
    ),
  doi: z
    .string()
    .optional()
    .describe(
      "The record's doi (10.… or a doi.org link), from a search result's doi field; a url or originalUrl is " +
        "not one. Needed only for an id outside those above. With a PMID it must be that PMID's doi: a different one is " +
        "refused. A Europe PMC id without it uses the doi of Europe PMC's record.",
    ),
  offset: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe("Character position to read the full text from: the nextOffset of the previous call. Default 0."),
  maxChars: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe("Return at most this many characters; the server's limit (default 50,000) is the most."),
};

/** Registers literature_fulltext, which returns an article's full text, or its abstract when no text is found. */
function registerFulltextTool(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    "literature_fulltext",
    {
      title: "Fetch full text for a scientific article (multi-database)",
      description:
        "Fetches an article's full text as markdown (plain text when format is pdf) via Europe PMC (a PMCID or PPR " +
        "preprint), Unpaywall (open access), institutional proxy (if configured) and direct DOI access; chinaxiv and " +
        "russiarxiv records come from ChinaRxiv as a machine translation (check originalUrl before relying on a number). " +
        "The warning opens with RETRACTED, NOTICE or EXPRESSION OF CONCERN when the record has that flag (see " +
        "literature_search); a retracted paper is no evidence. Without the text it says what each location answered " +
        "or skipped, and the abstract is returned, cut to maxChars (then truncated is true, no nextOffset; " +
        "literature_fetch has it whole). A long text comes in parts: see truncated, totalChars, offset. Use when the " +
        "abstract isn't enough (dosage, sample sizes, methods).",
      // Strict, like literature_search: a misnamed key errors instead of being stripped.
      inputSchema: z.object(literatureFulltextShape).strict(),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    (args) =>
      toolResult(() =>
        fetchFulltext(
          {
            id: args.id,
            ...(args.doi ? { doi: args.doi } : {}),
            ...(args.offset !== undefined ? { offset: args.offset } : {}),
            ...(args.maxChars !== undefined ? { maxChars: args.maxChars } : {}),
          },
          deps.cache,
          deps.ncbi,
          { unpaywall: deps.unpaywall },
        ),
      ),
  );
}

// ─── trials_search, trials_fetch ────────────────────────────────

// What a registration is and is not: said by both trial tools, whose descriptions a model may read alone.
const REGISTRATION_CAVEATS =
  "A registration is a plan, not evidence of effect: don't report it as a finding. hasResults and resultsPosted mean " +
  "results are on the registry page (url), which these tools don't return. Only a record's current version is shown, " +
  "so outcomes may differ from those registered at the start; earlier versions are in the record's history on " +
  "clinicaltrials.gov. ";

const trialsSearchShape = {
  query: z
    .string()
    .trim()
    .min(1, "The query is empty.")
    .optional()
    .describe(
      "Words, all required (ANDed): condition, intervention, acronym or sponsor. Upper-case OR and NOT, parentheses, " +
        "quotes and AREA[Field] expressions work; PubMed tags such as [tiab] don't, and a PMID goes in pmid. It is sent " +
        "to ClinicalTrials.gov: never include names, dates of birth, record numbers or other details that identify a person.",
    ),
  pmid: z
    .string()
    .trim()
    .min(1, "The pmid is empty.")
    .optional()
    .describe("A PubMed id: only registrations that list it; type BACKGROUND means merely cited."),
  status: z.array(z.enum(TRIAL_STATUSES)).optional().describe("Keep only these overall statuses."),
  hasResults: z.boolean().optional().describe("true: only records with results posted on the registry; false: only those without."),
  type: z.enum(TRIAL_TYPES).optional().describe("Keep only this study type."),
  startDate: z
    .object({ from: isoDate.optional(), to: isoDate.optional() })
    .strict()
    .optional()
    .describe("Study start date range: YYYY-MM-DD, YYYY-MM or YYYY; from or to alone leaves the other end open."),
  sort: z
    .enum(["relevance", "date"])
    .optional()
    .describe('"relevance" (default), or "date": the most recently first-posted registration first.'),
  maxResults: z.number().int().min(1).max(50).optional().describe("Records per page. Default 10, max 50."),
  pageToken: z
    .string()
    .trim()
    .min(1, "The pageToken is empty.")
    .optional()
    .describe("A result's nextPageToken, with the other arguments unchanged, for its next page. total comes with the first page only."),
};

/** Registers trials_search, which searches ClinicalTrials.gov's registrations. */
function registerTrialSearchTool(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    "trials_search",
    {
      title: "Search trial registrations (ClinicalTrials.gov)",
      description:
        "Search ClinicalTrials.gov registrations: status, design, enrollment, dates, primary outcomes and linked PubMed " +
        "ids. Use it for ongoing, unpublished or stopped studies, or to compare a paper's outcomes with the registered " +
        "ones. " +
        REGISTRATION_CAVEATS +
        "ClinicalTrials.gov only, not other registries: no hit does not mean no trial. Give query, pmid or both; " +
        "trials_fetch has arms, eligibility and all outcomes.",
      // Strict, like the literature tools: a misnamed key errors instead of being stripped.
      inputSchema: z.object(trialsSearchShape).strict(),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    (args) => toolResult(() => budgeted(deps, () => searchTrials(args, deps.trials))),
  );
}

const trialsFetchShape = {
  ids: z
    .array(z.string().trim().min(1, "An id can't be empty."))
    .min(1)
    .max(10)
    .describe(
      // Records differ widely in size: NCT07984756 prints at about 1,000 characters, NCT05412004 at 8,200 and NCT04173273,
      // with 68 secondary outcomes, at 25,900 (2026-12-23).
      "NCT ids (NCT and 8 digits), from trials_search or an article. A record with many outcomes runs to tens of " +
        "thousands of characters, so ask only for those you need.",
    ),
};

/** Registers trials_fetch, which returns whole registrations for given NCT ids. */
function registerTrialFetchTool(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    "trials_fetch",
    {
      title: "Fetch trial registrations (ClinicalTrials.gov)",
      description:
        "Fetch ClinicalTrials.gov registrations by NCT id: summary, arms, primary, secondary and other outcomes, " +
        "eligibility, sponsor, dates and references. " +
        REGISTRATION_CAVEATS +
        "Ids of other registries are not looked up. Ids without a record are listed in missing.",
      inputSchema: z.object(trialsFetchShape).strict(),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    (args) => toolResult(() => budgeted(deps, () => fetchTrials(args, deps.trials))),
  );
}
