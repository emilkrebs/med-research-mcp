/** How long a call waits for the records that say what the article's standing is. */

/**
 * How long, counted from the start of a call, the text of a PMCID or preprint waits for Europe PMC's record of it, and,
 * counted from when it is asked for, the text of a DOI that no record confirms for Europe PMC's record of the DOI, which
 * are asked for beside the text's own request, for the article's standing (see fetchFulltext). On 2026-11-16 the record of PMC12905075 by PMCID
 * answered in 50-301 ms (5 requests) and the text, `fullTextXML`, in 3.8-6.1 s (4 requests); the esummary of its PMID
 * 41695609 answered in 211-706 ms (8 requests: 5 alone, 3 inside a call), while 5 calls given the PMID and its DOI took
 * 1.1-21.0 s, one of which found no text. The record is there long before the text, and only a lookup that outlasts this is
 * left out of the warning (the warning then says, for a DOI's record, that its status wasn't checked). It is also the longest a call that was given a DOI waits for the record of its id, which says
 * whether the DOI is the id's own and where else to fetch from; one that outlasts it goes on with the DOI unchecked. A PMID
 * given alone waits for its esummary as long as it takes: without it there is no DOI to go on.
 */
export const STANDING_WAIT_MS = 3_000;

/**
 * The promise's value, or undefined when it fails or `ms` pass first. The promise goes on either way: whoever else
 * reads it still gets its answer, and the timer is cleared once it settles.
 */
export function within<T>(ms: number, promise: Promise<T>): Promise<T | undefined> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), ms);
    const settle = (value: T | undefined): void => {
      clearTimeout(timer);
      resolve(value);
    };
    promise.then(settle, () => settle(undefined));
  });
}
