/** The pacing of NCBI's requests (and of ClinicalTrials.gov's, ../trials/client.ts): serialized, and spaced to stay under a rate limit. */

import { SECOND_MS, sleep } from "../time.js";

/**
 * Spacing between requests, as a multiple of 1/limit. NCBI counts requests as they
 * arrive, and arrival times jitter: spaced exactly 1/3 s apart, 2 of 15 serialized
 * requests drew a 429; spaced 400 ms apart, 1 of 15 (2026-10-20). The rest is left
 * to retries (see ../request.ts).
 */
const SPACING_MARGIN = 1.2;

/**
 * Serializes requests and spaces them to respect NCBI's rate limit. A task runs
 * once every earlier one has finished and calls `pace()` before each request it
 * sends, so a task that waits out a 429 or retries a server error holds back the
 * whole queue.
 */
export class RateLimiter {
  private lastAt = 0;
  private tail: Promise<unknown> = Promise.resolve();
  private readonly gapMs: number;

  constructor(reqPerSec: number) {
    this.gapMs = (SECOND_MS / reqPerSec) * SPACING_MARGIN;
  }

  run<T>(task: (pace: () => Promise<void>) => Promise<T>): Promise<T> {
    const pace = async (): Promise<void> => {
      const wait = this.lastAt + this.gapMs - Date.now();
      if (wait > 0) await sleep(wait);
      this.lastAt = Date.now();
    };
    const result = this.tail.then(() => task(pace));
    // Keep the queue flowing whether or not this request succeeded.
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}
