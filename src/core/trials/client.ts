/**
 * The one request made to ClinicalTrials.gov: GET /studies of its API v2 (https://clinicaltrials.gov/api/v2), paced.
 *
 * No key is needed. The OpenAPI specification (https://clinicaltrials.gov/api/oas/v2) states no rate limit and no official
 * figure was found; third-party pages say about 50 requests a minute per IP (2026-12-23). So a client sends its requests
 * one after another, at least 1.2 s apart, retries included, and waits out a 429 as for every upstream (../request.ts).
 * Nothing is cached: the registry's terms ask that its data be kept current, and each call is one request.
 */

import type { AdapterHttp } from "../adapters/http.js";
import { errors } from "../errors.js";
import { RateLimiter } from "../ncbi/rate-limiter.js";
import { DEFAULT_TIMEOUT_MS, parseJson, requestWithRetries } from "../request.js";
import { USER_AGENT } from "../version.js";
import type { RawStudy } from "./parse.js";

const STUDIES_URL = "https://clinicaltrials.gov/api/v2/studies";
const SOURCE = "ClinicalTrials.gov";

/** A page of GET /studies. `totalCount` comes with the first page of a request that sets `countTotal`. */
export interface StudiesPage {
  studies: RawStudy[];
  totalCount?: number;
  nextPageToken?: string;
}

export class ClinicalTrialsClient {
  // The limiter spaces requests 1.2 times 1/limit apart: at one a second, 1.2 s.
  private readonly limiter = new RateLimiter(1);

  /** @param http stands in for the network in tests; by default requests go out with the shared retries. */
  constructor(private readonly http?: AdapterHttp) {}

  async studies(params: Record<string, string>): Promise<StudiesPage> {
    const url = `${STUDIES_URL}?${new URLSearchParams(params)}`;
    const page = await this.limiter.run(async (pace) => {
      if (this.http) {
        await pace();
        return this.http.json<StudiesPage>(url);
      }
      const body = await requestWithRetries(url, {
        timeoutMs: DEFAULT_TIMEOUT_MS,
        source: SOURCE,
        headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
        beforeAttempt: pace,
      });
      return parseJson<StudiesPage>(body, SOURCE);
    });
    if (!Array.isArray(page?.studies)) throw errors.parseFailure(`${SOURCE} answered without a list of studies`);
    return page;
  }
}
