/**
 * Searching and fetching trial registrations (see types.ts for what they are not). The query is ClinicalTrials.gov's and
 * goes out as `query.term`; the filters go into `filter.overallStatus` and, as AREA[] expressions built here from checked
 * values only, into `filter.advanced`.
 *
 * Facts about the API this rests on, checked 2026-12-23:
 * - Words are ANDed (creatine 2,693 records, cognition 20,303, both 174). OR and NOT work in upper case; `or` is a word.
 * - A PubMed tag is refused (`creatine[tiab]`: HTTP 400, "Error parsing query"), as are `creatine (`, `()` and
 *   `[18F]FDG` without quotes (with them it finds 2,118 records).
 * - A bare PMID finds nothing; AREA[ReferencePMID]38912654 finds the registration that lists it.
 * - Studies come unsorted unless `sort` says: the first hit for creatine differs with `@relevance`.
 * - A query of NCT ids only ignores every filter (the OpenAPI specification says so, and NCT05412004, an interventional
 *   study, came back under AREA[StudyType]OBSERVATIONAL).
 * - `totalCount` comes with the first page only, whatever `countTotal` says on a later one.
 * - A bad `pageToken` is a 400 too.
 * - A start date with a month only counts as the first of it: NCT01164020 (2010-08) is in RANGE[2010-08-01,2010-08-31] and
 *   not in RANGE[2010-08-02,MAX].
 * - `filter.ids` also finds a record by an alias id and returns it under its own (NCT05033340 gives NCT04173273).
 */

import { isoDateBound } from "../adapters/dates.js";
import { pageWindow } from "../adapters/paging.js";
import { comparable, PUBMED_TAG } from "../adapters/pubmed-query.js";
import { errors, isMedResearchError, type ResearchApiException } from "../errors.js";
import { canonicalPmid, isPmid } from "../ids.js";
import { ClinicalTrialsClient, type StudiesPage } from "./client.js";
import { DETAIL_FIELDS, parseTrial, parseTrialDetail, SEARCH_FIELDS } from "./parse.js";
import {
  TRIAL_STATUSES,
  TRIAL_TYPES,
  type TrialDetail,
  type TrialFetchInput,
  type TrialFetchOutput,
  type TrialSearchInput,
  type TrialSearchOutput,
} from "./types.js";

/** The client of a caller that passes none: one for the process, so that its requests are paced together. */
const sharedClient = new ClinicalTrialsClient();

/** A record can run to tens of thousands of characters, so a call takes a few. */
const MAX_FETCH_IDS = 10;

/** An NCT id; all zeros is none, and the API refuses it. */
const NCT_ID = /^NCT(?!0{8})\d{8}$/;

/** A query of nothing but NCT ids, separated by commas or spaces. */
const ONLY_NCT_IDS = /^[\s,]*(?:NCT\d+[\s,]*)+$/i;

/** A query that is a PubMed id as a caller writes one. */
const LOOKS_LIKE_PMID = /^(?:PMID\s*:?\s*)?\d{6,9}$/i;

/** PubMed's field tags, those a caller is likely to write. One missed here is refused by the registry itself. */
const PUBMED_TAG_NAMES: ReadonlySet<string> = new Set([
  "ad", "affiliation", "aid", "all", "all fields", "au", "author", "crdt", "date - publication", "dp", "edat", "filter",
  "gr", "ip", "journal", "la", "language", "majr", "mesh", "mesh major topic", "mesh terms", "mh", "nm", "ot", "pa",
  "pdat", "pg", "pmid", "pt", "publication type", "sb", "sh", "si", "ta", "text word", "ti", "tiab", "title",
  "title/abstract", "tw", "uid", "vi",
]);

/** A bracketed tag that no operator of ClinicalTrials.gov opens (AREA[Title] is its syntax, creatine[title] is not). */
const TAG_IN_QUERY = new RegExp(String.raw`(?<!\b(?:AREA|SEARCH|EXPANSION|COVERAGE|TILT|RANGE|DISTANCE))${PUBMED_TAG}`, "gi");

function checkQuery(query: string | undefined): string | undefined {
  const given = query?.trim();
  if (!given) return undefined;
  for (const match of given.matchAll(TAG_IN_QUERY)) {
    // Without its modifier: "tiab:~3", "mh:noexp".
    if (!PUBMED_TAG_NAMES.has(comparable(match[1]!).replace(/\s*:.*$/, ""))) continue;
    throw errors.invalidInput(
      `The query holds the PubMed field tag ${match[0]}, which ClinicalTrials.gov can't read. Leave the tags out: words, ` +
        `quoted phrases, parentheses and upper-case OR and NOT work, and AREA[...] is its own way to name a field.`,
    );
  }
  return given;
}

/** The PMID as digits, from "12345678", "PMID:12345678" or "MED:12345678". */
function checkPmid(pmid: string | undefined): string | undefined {
  const given = pmid?.trim();
  if (!given) return undefined;
  const digits = canonicalPmid(given);
  if (!isPmid(digits) || digits === "0") throw errors.invalidInput(`pmid ${JSON.stringify(given)} is not a PMID: give its digits.`);
  return digits;
}

function checkStatuses(status: string[] | undefined): string[] {
  const given = [...new Set((status ?? []).map((value) => value.trim().toUpperCase()))];
  const unknown = given.filter((value) => !(TRIAL_STATUSES as readonly string[]).includes(value));
  if (unknown.length > 0) {
    throw errors.invalidInput(`Unknown status ${unknown.map((s) => JSON.stringify(s)).join(", ")}. Use ${TRIAL_STATUSES.join(", ")}.`);
  }
  return given;
}

/** One end of the start date range as a full date: a year or month covers all of it. */
function startDateBound(value: string | undefined, bound: "from" | "to"): string | undefined {
  if (!value) return undefined;
  const date = isoDateBound(value, bound);
  if (!date) throw errors.invalidInput(`startDate.${bound} ${JSON.stringify(value)} is not a date. Use YYYY-MM-DD, YYYY-MM or YYYY.`);
  return date;
}

function startDateClause({ startDate }: TrialSearchInput): string | undefined {
  const from = startDateBound(startDate?.from, "from");
  const to = startDateBound(startDate?.to, "to");
  if (!from && !to) return undefined;
  if (from && to && from > to) throw errors.invalidInput(`startDate.from (${startDate!.from}) is after startDate.to (${startDate!.to}).`);
  return `AREA[StartDate]RANGE[${from ?? "MIN"},${to ?? "MAX"}]`;
}

/** The parts of `filter.advanced`: everything in them is checked, so a caller's value can't add to the expression. */
function advancedClauses(input: TrialSearchInput, pmid: string | undefined): string[] {
  const { type, hasResults } = input;
  if (type !== undefined && !TRIAL_TYPES.includes(type)) {
    throw errors.invalidInput(`Unknown type ${JSON.stringify(type)}. Use ${TRIAL_TYPES.join(", ")}.`);
  }
  return [
    pmid ? `AREA[ReferencePMID]${pmid}` : undefined,
    hasResults === undefined ? undefined : `AREA[HasResults]${hasResults ? "true" : "false"}`,
    type ? `AREA[StudyType]${type}` : undefined,
    startDateClause(input),
  ].filter((clause): clause is string => clause !== undefined);
}

/** A 400: the registry drops no reason on the way (see ../request.ts), so name what can be wrong. */
function refusedSearch(query: string | undefined, pageToken: string | undefined): ResearchApiException {
  const reasons = [
    query
      ? "Check the query: PubMed field tags such as [tiab] aren't read here, parentheses and quotes must balance, a name " +
        'with brackets goes in quotes ("[18F]FDG"), and AREA[...] must name a field of the registry.'
      : undefined,
    pageToken ? "The pageToken must be the nextPageToken of this same search; leave it out to start again." : undefined,
  ].filter(Boolean);
  return errors.invalidInput(["ClinicalTrials.gov refused this search (HTTP 400).", ...reasons].join(" "));
}

/** What a first page without a record says, so that it doesn't read as "there is no such trial". */
function emptyWarning(query: string | undefined, pmid: string | undefined, filtered: boolean): string {
  if (!query && !filtered) {
    return (
      `No ClinicalTrials.gov record lists PMID ${pmid} among its references. That does not show that the publication ` +
      `reports no registered trial: its abstract may name a registry id.`
    );
  }
  const asPmid =
    query && LOOKS_LIKE_PMID.test(query) ? `${JSON.stringify(query)} was searched as a word: pass a PubMed id as pmid. ` : "";
  return (
    `${asPmid}No ClinicalTrials.gov registration matched. Every word is required: try fewer words, synonyms joined with ` +
    `upper-case OR, or fewer filters. Other registries are not searched, so this does not show that no trial exists.`
  );
}

/**
 * Search ClinicalTrials.gov. Throws INVALID_INPUT for a search without `query` and `pmid`, a PubMed field tag, an unknown
 * status or type, a pmid or date that is none, and a search the registry refuses.
 */
export async function searchTrials(input: TrialSearchInput, client: ClinicalTrialsClient = sharedClient): Promise<TrialSearchOutput> {
  const query = checkQuery(input.query);
  const pmid = checkPmid(input.pmid);
  if (!query && !pmid) throw errors.invalidInput("Give a query, a pmid or both.");
  const statuses = checkStatuses(input.status);
  const clauses = advancedClauses(input, pmid);
  const filtered = statuses.length > 0 || clauses.length > (pmid ? 1 : 0);
  if (query && ONLY_NCT_IDS.test(query) && (statuses.length > 0 || clauses.length > 0)) {
    throw errors.invalidInput(
      "ClinicalTrials.gov ignores every filter, pmid included, for a query of NCT ids only. Use trials_fetch for known " +
        "ids, or leave the filters out.",
    );
  }
  const pageToken = input.pageToken?.trim() || undefined;

  let page: StudiesPage;
  try {
    page = await client.studies({
      ...(query ? { "query.term": query } : {}),
      ...(statuses.length > 0 ? { "filter.overallStatus": statuses.join("|") } : {}),
      ...(clauses.length > 0 ? { "filter.advanced": clauses.join(" AND ") } : {}),
      fields: SEARCH_FIELDS.join(","),
      sort: input.sort === "date" ? "StudyFirstPostDate:desc" : "@relevance",
      pageSize: String(pageWindow(input).size),
      countTotal: "true",
      ...(pageToken ? { pageToken } : {}),
    });
  } catch (err) {
    if (isMedResearchError(err) && err.httpStatus === 400) throw refusedSearch(query, pageToken);
    throw err;
  }

  const trials = page.studies.flatMap((study) => parseTrial(study, pmid) ?? []);
  const { totalCount: total, nextPageToken } = page;
  const dataDate = trials.find((trial) => trial.dataDate)?.dataDate;
  const warnings = !pageToken && trials.length === 0 && !nextPageToken ? [emptyWarning(query, pmid, filtered)] : [];
  return {
    trials,
    ...(total !== undefined ? { total } : {}),
    ...(query ? { query } : {}),
    ...(nextPageToken ? { nextPageToken } : {}),
    source: "ClinicalTrials.gov",
    ...(dataDate ? { dataDate } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

/** The ids to ask for: trimmed, in upper case, each once. */
function checkIds(ids: string[]): string[] {
  const given = ids.map((id) => id.trim());
  const malformed = given.filter((id) => !NCT_ID.test(id.toUpperCase()));
  if (malformed.length > 0) {
    throw errors.invalidInput(
      `Not a ClinicalTrials.gov id: ${malformed.map((id) => JSON.stringify(id)).join(", ")}. An id is NCT followed by ` +
        `8 digits; ids of other registries are not looked up.`,
    );
  }
  const wanted = [...new Set(given.map((id) => id.toUpperCase()))];
  if (wanted.length === 0 || wanted.length > MAX_FETCH_IDS) {
    throw errors.invalidInput(`Give 1 to ${MAX_FETCH_IDS} NCT ids (got ${wanted.length}).`);
  }
  return wanted;
}

/**
 * Fetch registrations by NCT id, in the order asked for, in one request. Ids without a record are listed in `missing`.
 * Throws INVALID_INPUT for an id that is no NCT id, and for more than 10 or none.
 */
export async function fetchTrials(input: TrialFetchInput, client: ClinicalTrialsClient = sharedClient): Promise<TrialFetchOutput> {
  const ids = checkIds(input.ids);
  const page = await client.studies({
    "filter.ids": ids.join(","),
    fields: DETAIL_FIELDS.join(","),
    pageSize: String(ids.length),
  });

  // Each record by its id and by its aliases, under which it may have been asked for.
  const records = new Map<string, TrialDetail>();
  for (const study of page.studies) {
    const trial = parseTrialDetail(study);
    if (!trial) continue;
    records.set(trial.id, trial);
    for (const alias of study.protocolSection?.identificationModule?.nctIdAliases ?? []) records.set(alias, trial);
  }

  const trials = new Set<TrialDetail>();
  const missing: string[] = [];
  const warnings: string[] = [];
  for (const id of ids) {
    const trial = records.get(id);
    if (!trial) {
      missing.push(id);
      continue;
    }
    trials.add(trial);
    if (trial.id !== id) warnings.push(`${id} is an alias of ${trial.id}, whose record is returned.`);
  }
  return {
    trials: [...trials],
    missing,
    source: "ClinicalTrials.gov",
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}
