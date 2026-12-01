/**
 * The probe of a zero-result search: the query searched again without each of its words, for the count, so that the
 * warning can name the word that blocks it (see {@link describeProbes} for what it says). Models otherwise drop words one
 * tool call at a time.
 */

import { chinaxivHeaders } from "../adapters/chinarxiv.js";
import type { DatabaseAdapter } from "../adapters/registry.js";
import { isMedResearchError } from "../errors.js";
import { withDeadline } from "../request.js";
import { MINUTE_MS } from "../time.js";
import type { SearchInput } from "../types.js";

/** The most words a query may have to be probed: a probe costs a request per word and database. */
const PROBE_MAX_WORDS = 5;
/** The time all the probes of one search get: they are an extra, and a slow database must not hold the answer back. */
const PROBE_TIME_MS = 10_000;
/** The share of a database's request allowance that probes may use, so that the caller's own searches keep the rest. */
const PROBE_SHARE = 1 / 3;
/** ChinaRxiv's requests a minute with an X-API-Email header (its OpenAPI spec; see requestAllowance). */
const CHINAXIV_PER_MINUTE_WITH_EMAIL = 300;
/** ChinaRxiv's requests a minute without an X-API-Email header. */
const CHINAXIV_PER_MINUTE_WITHOUT_EMAIL = 30;

/**
 * The request allowance of a database whose adapter doesn't pace its own requests (the NCBI client does: ncbi/rate-limiter.ts),
 * with the group of adapters that share it, or undefined when none is known. ChinaXiv and RussiaRxiv are two
 * corpora of one API, which allows 30 requests a minute anonymously and 300 with an X-API-Email header (its OpenAPI
 * spec, https://chinarxiv.org/api/openapi.json, checked 2026-11-16); a 429 with a Retry-After over 5 s is not waited
 * out (request.ts), so a request over the limit fails, and so would the caller's next search. Europe PMC sends no
 * rate-limit header, and its documentation (europepmc.org/RestfulWebService) answered 403 from here: no limit is known,
 * and its adapter paces nothing; a search sends at most {@link PROBE_MAX_WORDS} probes to it, and PubMed's client queues its own.
 */
function requestAllowance(adapterId: string): { group: string; perMinute: number } | undefined {
  if (adapterId !== "chinaxiv" && adapterId !== "russiarxiv") return undefined;
  return { group: "chinarxiv", perMinute: chinaxivHeaders()["X-API-Email"] ? CHINAXIV_PER_MINUTE_WITH_EMAIL : CHINAXIV_PER_MINUTE_WITHOUT_EMAIL };
}

/** When the probes of each allowance group were sent, within the last minute. */
const probesSent = new Map<string, number[]>();

/** Take `count` probe requests from a group's allowance for this minute; false, taking none, when it doesn't hold that many. */
function takeProbes(group: string, perMinute: number, count: number): boolean {
  const now = Date.now();
  const recent = (probesSent.get(group) ?? []).filter((sentAt) => now - sentAt < MINUTE_MS);
  const taken = recent.length + count <= Math.floor(perMinute * PROBE_SHARE);
  probesSent.set(group, taken ? [...recent, ...Array<number>(count).fill(now)] : recent);
  return taken;
}

/** Forget the probes sent so far; for tests, which share one process (and so one allowance) with the others. */
export function resetProbeAllowance(): void {
  probesSent.clear();
}

const BOOLEAN_OPERATORS: ReadonlySet<string> = new Set(["AND", "OR", "NOT"]);

/**
 * The words of a query worth probing: 2 to 5 plain words, without quotes, parentheses, brackets (field
 * tags), colons or the operators AND, OR and NOT, a word once however often it is repeated (ignoring case);
 * undefined for any other query, which can't be told apart word by word, or has no word to leave out.
 */
export function probeWords(query: string): string[] | undefined {
  const text = query.trim();
  if (/["()[\]:]/.test(text)) return undefined;
  const words = text.split(/\s+/);
  if (words.length < 2 || words.length > PROBE_MAX_WORDS || words.some((w) => BOOLEAN_OPERATORS.has(w))) return undefined;
  const distinct = words.filter((w, i) => words.findIndex((v) => v.toLowerCase() === w.toLowerCase()) === i);
  return distinct.length >= 2 ? distinct : undefined;
}

/** What a probe of one database found: the count of the query without each word, undefined where no answer came. */
export interface ProbeOutcome {
  adapter: DatabaseAdapter;
  counts: (number | undefined)[];
}

/** What one probe came to: the count, undefined for a failed probe, "refused" for one the database or the time refused. */
type ProbeAnswer = number | undefined | "refused";

/** The search a probe sends: the query, one result for the count, page 1, and the filters of `input`, no sort. */
function probeInput(input: SearchInput, query: string): SearchInput {
  return {
    query,
    maxResults: 1,
    page: 1,
    ...(input.dateRange ? { dateRange: input.dateRange } : {}),
    ...(input.studyTypes ? { studyTypes: input.studyTypes } : {}),
    ...(input.minDesignTier !== undefined ? { minDesignTier: input.minDesignTier } : {}),
    ...(input.language ? { language: input.language } : {}),
  };
}

/** The count of the query of `words` without `word`, as the adapter answers it; see {@link ProbeAnswer}. */
async function countWithout(adapter: DatabaseAdapter, input: SearchInput, words: string[], word: string): Promise<ProbeAnswer> {
  try {
    return (await adapter.search(probeInput(input, words.filter((w) => w !== word).join(" ")))).count;
  } catch (err) {
    if (!isMedResearchError(err)) return undefined;
    // A PubMed client set to refuse a query over a `broadThreshold` says how many hits there are: the word left out blocks the rest.
    if (err.code === "QUERY_TOO_BROAD") return Number(/\d+/.exec(err.message)?.[0]) || undefined;
    return err.code === "RATE_LIMIT" || err.code === "TIMEOUT" ? "refused" : undefined;
  }
}

const counted = (answer: ProbeAnswer): number | undefined => (typeof answer === "number" ? answer : undefined);

/** One database's probes: all at once, or, for a database with a request allowance, one at a time and none after a refusal. */
async function probeAdapter(adapter: DatabaseAdapter, input: SearchInput, words: string[]): Promise<ProbeOutcome> {
  if (!requestAllowance(adapter.id)) {
    return { adapter, counts: (await Promise.all(words.map((w) => countWithout(adapter, input, words, w)))).map(counted) };
  }
  const counts: (number | undefined)[] = [];
  let refused = false;
  for (const word of words) {
    const answer: ProbeAnswer = refused ? undefined : await countWithout(adapter, input, words, word);
    refused = refused || answer === "refused";
    counts.push(counted(answer));
  }
  return { adapter, counts };
}

/**
 * Search each database again without each of `words` in turn, for the count: `maxResults: 1`, page 1, the filters
 * of the search and no sort, through the adapter's own `search` (so its pacing and caches apply), one request
 * on each (PubMed's takes up to 500 ids with it, in the one request). The databases go side by side, within
 * {@link PROBE_TIME_MS}. One with a request allowance (see {@link requestAllowance}) gets its probes one at a time,
 * and no more when it refuses one with a rate limit; the others all at once, as a broad query can take Europe PMC
 * 7 s (2026-11-16), and probes in turn would not fit the time (PubMed's client queues its requests itself). A probe
 * that fails leaves its count undefined and is never an error (a query too broad for a PubMed client with a `broadThreshold`
 * is the exception: its count, which the error carries, is the probe's). A database whose allowance can't take {@link PROBE_SHARE}
 * of its minute for all its probes more is left out of the result, so that probes never use more than that share.
 */
export async function probeZeroResult(input: SearchInput, adapters: DatabaseAdapter[], words: string[]): Promise<ProbeOutcome[]> {
  // Taken before any request is sent, so that two searches at once can't both spend the same share.
  const probed = adapters.filter((adapter) => {
    const allowance = requestAllowance(adapter.id);
    return !allowance || takeProbes(allowance.group, allowance.perMinute, words.length);
  });
  return withDeadline(PROBE_TIME_MS, () => Promise.all(probed.map((adapter) => probeAdapter(adapter, input, words))));
}
