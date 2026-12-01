/**
 * One upstream GET with the retries every database client shares: the NCBI
 * client (ncbi/client.ts) and the adapters' HTTP seam (adapters/http.ts); and {@link parseJson},
 * which both read a JSON body with.
 *
 * - A 429 is waited out for the server's Retry-After, at most twice, before
 *   RATE_LIMIT reaches the caller.
 * - A 500, 502, 503 or 504, a timeout or a dropped connection is retried at most
 *   twice, after 0.5 s and then 1 s: overloaded servers and the gateways in front
 *   of them often answer the next request. Other statuses fail at once.
 *
 * The timeout covers the whole response, body included: a body that stalls or
 * breaks off is retried like a connection that does.
 *
 * Every retry must fit in {@link RETRY_BUDGET_MS} from the first attempt, and a
 * retry's timeout is cut to what is left of it. A tool call makes several
 * requests in a row (PubMed: esearch, esummary, efetch), and a hosted server sits
 * behind a gateway that gives up on a slow call and answers 504 itself, so a call
 * run by {@link withDeadline} also bounds every attempt of every request it makes,
 * time spent waiting in the NCBI client's queue included.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { errors, isMedResearchError, type ResearchApiException } from "./errors.js";
import { SECOND_MS, sleep } from "./time.js";

/** The timeout of each attempt unless the client sets its own: the NCBI client, the adapters' HTTP seam and Unpaywall all default to it. */
export const DEFAULT_TIMEOUT_MS = 15 * SECOND_MS;
/** 429s retried, after the server's Retry-After, before RATE_LIMIT reaches the caller. */
const RATE_LIMIT_RETRIES = 2;
/** The longest Retry-After waited out (NCBI sends 2 s); a longer one goes to the caller. */
const MAX_RETRY_WAIT_S = 5;
/** Retries of a server error, a timeout or a dropped connection. */
const TRANSIENT_RETRIES = 2;
/** Statuses that an overloaded server or a gateway in front of it sends, and that usually clear. */
const TRANSIENT_STATUSES: ReadonlySet<number> = new Set([500, 502, 503, 504]);
/** Wait before the first transient retry; it doubles for the next. */
const BACKOFF_MS = SECOND_MS / 2;
/** No retry starts later than this after the first attempt. */
const RETRY_BUDGET_MS = 20 * SECOND_MS;
/** The shortest timeout an attempt is worth sending with. */
const MIN_ATTEMPT_MS = 2 * SECOND_MS;

/** When the current call must be done, in ms since the epoch; set by {@link withDeadline}. */
const callDeadline = new AsyncLocalStorage<number>();

/**
 * Run a call whose requests must be done within `ms`: each attempt's timeout is cut to what is
 * left, and once too little is left, requests fail with TIMEOUT instead of being sent. A
 * deadline inside another keeps the earlier of the two.
 */
export function withDeadline<T>(ms: number, call: () => Promise<T>): Promise<T> {
  return callDeadline.run(Math.min(Date.now() + ms, callDeadline.getStore() ?? Infinity), call);
}

export interface RequestOptions {
  /** Timeout of each attempt in ms; a retry gets at most what is left of the budget. */
  timeoutMs: number;
  headers: Record<string, string>;
  /** The service, named in errors: "PubMed", "Europe PMC", … */
  source: string;
  /** Runs before every attempt, retries included; the NCBI client paces its requests here. */
  beforeAttempt?: () => Promise<void>;
}

/** What one request came to, for {@link requestWithRetries} to decide what follows. */
type Attempt =
  | { kind: "ok"; body: string }
  | { kind: "rate-limited"; retryAfter: number }
  // A server error, a dropped connection or a body that broke off: a failure that may clear.
  | { kind: "failed"; message: string; httpStatus?: number }
  // The attempt's own timeout cut it short.
  | { kind: "timed-out"; message: string };

/**
 * One GET with a timeout of `timeoutMs` for the response and its body, and what came of it. Throws for a status that
 * won't change (404), which no retry helps.
 */
async function attemptOnce(url: string, options: RequestOptions, timeoutMs: number, attempt: number): Promise<Attempt> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ac.signal, headers: options.headers });
    if (res.status === 429) {
      const retryAfter = Number(res.headers.get("retry-after")) || 1;
      await res.body?.cancel();
      return { kind: "rate-limited", retryAfter };
    }
    // Read within the timeout, so that a body that stalls or breaks off is retried too.
    if (res.ok) return { kind: "ok", body: await res.text() };
    await res.body?.cancel();
    const message = `${options.source} returned HTTP ${res.status}${attempt > 1 ? ` (attempt ${attempt})` : ""}`;
    if (!TRANSIENT_STATUSES.has(res.status)) throw errors.network(message, res.status);
    return { kind: "failed", message, httpStatus: res.status };
  } catch (err) {
    if (isMedResearchError(err)) throw err;
    if (ac.signal.aborted) return { kind: "timed-out", message: `${options.source} didn't answer within ${Math.round(timeoutMs / 100) / 10} s` };
    return { kind: "failed", message: err instanceof Error ? err.message : String(err) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * GET a URL and return the body of the successful response. Throws RATE_LIMIT for a 429 its
 * retries don't clear, TIMEOUT when the call's deadline cuts an attempt short or leaves no time to send
 * one, and NETWORK_ERROR for any other failure, after retrying the transient ones. A NETWORK_ERROR
 * that was an HTTP response carries its status as `httpStatus`: a caller can tell an id the upstream
 * has no record of (404) from an outage.
 */
export async function requestWithRetries(url: string, options: RequestOptions): Promise<string> {
  const started = Date.now();
  // Retries stop at the budget; every attempt, the first included, at the call's deadline.
  const retryDeadline = started + RETRY_BUDGET_MS;
  const deadline = callDeadline.getStore() ?? Infinity;
  let rateLimited = 0;
  let transient = 0;
  /** What the last attempt got, and its message without the error code's prefix. */
  let failure: ResearchApiException | undefined;
  let detail: string | undefined;
  const fail = (message: string, httpStatus?: number): ResearchApiException => {
    detail = message;
    return (failure = errors.network(message, httpStatus));
  };
  for (let attempt = 1; ; attempt += 1) {
    await options.beforeAttempt?.();
    const now = Date.now();
    const callLeft = deadline - now;
    const left = Math.min(attempt === 1 ? Infinity : retryDeadline - now, callLeft);
    if (left < MIN_ATTEMPT_MS) throw callLeft < MIN_ATTEMPT_MS ? errors.outOfTime(options.source, detail) : failure!;
    const timeoutMs = Math.min(options.timeoutMs, left);
    const result = await attemptOnce(url, options, timeoutMs, attempt);
    if (result.kind === "ok") return result.body;
    if (result.kind === "rate-limited") {
      const { retryAfter } = result;
      failure = errors.rateLimit(retryAfter, options.source);
      const late = Date.now() + retryAfter * SECOND_MS + MIN_ATTEMPT_MS > Math.min(retryDeadline, deadline);
      if (rateLimited >= RATE_LIMIT_RETRIES || retryAfter > MAX_RETRY_WAIT_S || late) throw failure;
      rateLimited += 1;
      await sleep(retryAfter * SECOND_MS);
      continue;
    }
    // The call's deadline, not the request's timeout, cut the attempt short.
    if (result.kind === "timed-out" && callLeft <= timeoutMs) throw errors.outOfTime(options.source, result.message);
    fail(result.message, result.kind === "failed" ? result.httpStatus : undefined);
    const retryAt = Date.now() + BACKOFF_MS * 2 ** transient + MIN_ATTEMPT_MS;
    if (transient >= TRANSIENT_RETRIES || retryAt > retryDeadline) throw failure;
    if (retryAt > deadline) throw errors.outOfTime(options.source, detail);
    await sleep(BACKOFF_MS * 2 ** transient);
    transient += 1;
  }
}

/** The JSON in a response body. Throws PARSE_FAILURE, with the parser's message, for a body that isn't JSON; `from` names the answer in the message the parser gives none for. */
export function parseJson<T>(body: string, from: string): T {
  try {
    return JSON.parse(body) as T;
  } catch (err) {
    throw errors.parseFailure(err instanceof Error ? err.message : `invalid JSON from ${from}`);
  }
}
