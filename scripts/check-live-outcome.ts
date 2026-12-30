/**
 * What a live check comes to, and how the checks are run: apart from check-live.ts so that tests/check-live.test.ts can
 * test both without asking any upstream.
 *
 * The two failures call for different work. CHANGED means an upstream answered and the library made something else of
 * the answer than the check expects: a parser or a request to look at. UNREACHABLE means there was no answer to judge
 * (network, timeout, 5xx, 429): run it again later. Only CHANGED fails the run (see exitCode).
 */

import { errors, isMedResearchError, type ResearchApiException } from "../src/core/index.js";
import { withDeadline } from "../src/core/request.js";
import { SECOND_MS } from "../src/core/time.js";

export type Failure = "CHANGED" | "UNREACHABLE";

export interface Result {
  name: string;
  outcome: "ok" | Failure;
  reason?: string;
}

export interface Check {
  name: string;
  /** Resolves when the upstream answered as expected; throws otherwise. */
  run: () => Promise<void>;
}

/** The longest reason printed: an upstream's error message can be a whole page. */
const REASON_MAX_CHARS = 300;
/** How long past its deadline a check that ignores it is waited for. */
const GRACE_MS = SECOND_MS;

/** An answer that is not what the check expects. */
export class Changed extends Error {}

/** Throws {@link Changed} with `reason` unless `condition` holds. */
export function expect(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Changed(reason);
}

/**
 * PubMed answers HTTP 200 with its own failure in the body; the library reports it as PARSE_FAILURE (see TERM_ERROR in
 * src/core/ncbi/esearch.ts, which tells the errors about a term apart first).
 */
const PUBMED_BACKEND_DOWN = /esearch error: .*(Search Backend failed|temporarily unavailable)/i;

function isOutage(error: ResearchApiException): boolean {
  if (error.code === "RATE_LIMIT" || error.code === "TIMEOUT") return true;
  if (error.code === "PARSE_FAILURE") return PUBMED_BACKEND_DOWN.test(error.message);
  if (error.code !== "NETWORK_ERROR") return false;
  // No status: no response. A 4xx other than 408 and 429 is an answer, and says the request is no longer accepted.
  const status = error.httpStatus;
  return status === undefined || status === 408 || status === 429 || status >= 500;
}

/** A failure of `fetch` itself, where no client of the library turned it into one of its errors. */
function isFetchFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.name === "AbortError" || error.name === "TimeoutError" || (error instanceof TypeError && error.message === "fetch failed");
}

/** Which of the two failures `error` is, and why, on one line: a line break would let an upstream's text start a line of the CI log. */
export function classify(error: unknown): { outcome: Failure; reason: string } {
  const message = error instanceof Error ? error.message : String(error);
  const reason = message.replace(/\s+/g, " ").trim().slice(0, REASON_MAX_CHARS);
  const unreachable = isMedResearchError(error) ? isOutage(error) : isFetchFailure(error);
  return { outcome: unreachable ? "UNREACHABLE" : "CHANGED", reason };
}

/** Run one check, whose requests must be done within `timeoutMs`. Never throws. */
export async function runCheck({ name, run }: Check, timeoutMs: number): Promise<Result> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      // The library's requests end at the deadline; the timer is for what doesn't go through them.
      withDeadline(timeoutMs, run),
      new Promise<never>((_, reject) => {
        const after = timeoutMs + GRACE_MS;
        timer = setTimeout(() => reject(errors.outOfTime(name, `no answer within ${after / SECOND_MS} s`)), after);
      }),
    ]);
    return { name, outcome: "ok" };
  } catch (error) {
    return { name, ...classify(error) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Run the checks of each upstream in turn, the upstreams at the same time: none is asked two things at once by this
 * script, and a slow one doesn't hold up the others. Results come in the order given.
 */
export async function runChecks(upstreams: readonly (readonly Check[])[], timeoutMs: number): Promise<Result[]> {
  const results = await Promise.all(
    upstreams.map(async (checks) => {
      const out: Result[] = [];
      for (const check of checks) out.push(await runCheck(check, timeoutMs));
      return out;
    }),
  );
  return results.flat();
}

export function formatResult({ name, outcome, reason }: Result): string {
  return `${outcome.padEnd("UNREACHABLE".length)}  ${name}${reason ? `: ${reason}` : ""}`;
}

/**
 * The GitHub Actions command that shows an unreachable upstream as a warning on the run's page, as the run passes all the
 * same. A `%` starts an escape in a command, so it is escaped itself; {@link classify} has already removed line breaks.
 */
export function formatWarning({ name, reason }: Result): string {
  return `::warning title=Upstream unreachable::${`${name}${reason ? `: ${reason}` : ""}`.replaceAll("%", "%25")}`;
}

/** 1 when an answer changed, which is for this repository to look at; an outage is the upstream's to end, and only warns. */
export function exitCode(results: readonly Result[]): 0 | 1 {
  return results.some((r) => r.outcome === "CHANGED") ? 1 : 0;
}
