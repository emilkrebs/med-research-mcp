import { afterEach, describe, expect, it, vi } from "vitest";
import { Changed, classify, exitCode, expect as expectLive, formatResult, formatWarning, runChecks, type Check, type Result } from "../scripts/check-live-outcome.js";
import { errors } from "../src/core/errors.js";

/** The live check's own logic (`npm run check:live`); the upstreams themselves are never asked here. */

describe("live check: CHANGED or UNREACHABLE", () => {
  it.each([
    ["no response", errors.network("fetch failed")],
    ["a 500", errors.network("returned HTTP 500", 500)],
    ["a 503", errors.network("returned HTTP 503", 503)],
    ["a 408", errors.network("returned HTTP 408", 408)],
    ["a 429 as a status", errors.network("returned HTTP 429", 429)],
    ["a rate limit", errors.rateLimit(60, "ChinaRxiv")],
    ["a timeout", errors.outOfTime("Europe PMC", "didn't answer within 15 s")],
    ["PubMed's failure in a 200", errors.parseFailure("esearch error: Search Backend failed: … Search is temporarily unavailable.")],
    ["a bare fetch failure", new TypeError("fetch failed")],
    ["a bare abort", new DOMException("This operation was aborted", "AbortError")],
  ])("is UNREACHABLE for %s", (_, error) => {
    expect(classify(error).outcome).toBe("UNREACHABLE");
  });

  it.each([
    ["an unexpected shape", new Changed("record 1 has no abstract")],
    ["a 400", errors.network("returned HTTP 400", 400)],
    ["a 403", errors.network("returned HTTP 403", 403)],
    ["a 404", errors.network("returned HTTP 404", 404)],
    ["a body that can't be parsed", errors.parseFailure("Unexpected token '<'")],
    ["a refused request", errors.invalidInput("PubMed couldn't read the query")],
    ["a record that is gone", errors.notFound("PMC1", "Europe PMC")],
    ["code that chokes on the answer", new TypeError("Cannot read properties of undefined (reading 'data')")],
  ])("is CHANGED for %s", (_, error) => {
    expect(classify(error).outcome).toBe("CHANGED");
  });

  it("gives the reason on one short line, so an upstream's text can't start a line of the CI log", () => {
    const { reason } = classify(errors.parseFailure(`bad\n::error::injected\r\n${"x".repeat(1000)}`));
    expect(reason).not.toMatch(/[\r\n]/);
    expect(reason.length).toBeLessThanOrEqual(300);
  });

  it("throws Changed for a failed expectation", () => {
    expect(() => expectLive(false, "no records")).toThrow(Changed);
    expect(() => expectLive([1].length, "no records")).not.toThrow();
  });
});

describe("live check: what fails the run", () => {
  const ok: Result = { name: "a", outcome: "ok" };
  const unreachable: Result = { name: "b", outcome: "UNREACHABLE", reason: "returned HTTP 500" };
  const changed: Result = { name: "c", outcome: "CHANGED", reason: "no records" };

  it.each([
    ["every check is ok", [ok, ok], 0],
    ["an upstream is unreachable", [ok, unreachable], 0],
    ["an answer changed", [ok, changed], 1],
    ["an answer changed while another upstream is unreachable", [changed, unreachable], 1],
  ])("when %s", (_, results, code) => {
    expect(exitCode(results)).toBe(code);
  });

  it("warns of an unreachable upstream in a GitHub Actions command, with % escaped", () => {
    expect(formatWarning(unreachable)).toBe("::warning title=Upstream unreachable::b: returned HTTP 500");
    expect(formatWarning({ ...unreachable, reason: "bad %0A::error::x" })).toBe("::warning title=Upstream unreachable::b: bad %250A::error::x");
  });
});

describe("live check: running", () => {
  afterEach(() => vi.useRealTimers());

  it("asks one upstream in turn and the upstreams side by side, and reports in the order given", async () => {
    const log: string[] = [];
    const check = (name: string, turns: number): Check => ({
      name,
      run: async () => {
        log.push(`start ${name}`);
        for (let i = 0; i < turns; i++) await null;
        log.push(`end ${name}`);
      },
    });

    const results = await runChecks([[check("a1", 20), check("a2", 1)], [check("b", 1)]], 10_000);

    expect(log).toEqual(["start a1", "start b", "end b", "end a1", "start a2", "end a2"]);
    expect(results).toEqual([
      { name: "a1", outcome: "ok" },
      { name: "a2", outcome: "ok" },
      { name: "b", outcome: "ok" },
    ]);
  });

  it("goes on after a failed check, and gives up on one that never answers", async () => {
    vi.useFakeTimers();
    const running = runChecks(
      [
        [
          { name: "hangs", run: () => new Promise<void>(() => {}) },
          {
            name: "changed",
            run: async () => {
              throw new Changed("no records");
            },
          },
          { name: "fine", run: async () => {} },
        ],
      ],
      5_000,
    );

    await vi.advanceTimersByTimeAsync(6_000);

    expect((await running).map(formatResult)).toEqual([
      "UNREACHABLE  hangs: no answer within 6 s: the call ran out of time",
      "CHANGED      changed: no records",
      "ok           fine",
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });
});
