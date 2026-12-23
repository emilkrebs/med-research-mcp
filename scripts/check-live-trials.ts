/**
 * The ClinicalTrials.gov check of `npm run check:live` (see check-live.ts): a search and a fetch of one long-settled
 * trial through the library. As there, it asserts only what can't change about the record.
 */

import { fetchTrials, searchTrials } from "../src/core/index.js";
import { expect } from "./check-live-outcome.js";

/** ACCORD: registered in 1999, completed, with results on the registry, and one of its result papers (2026-12-23). */
const NCT_ID = "NCT00000620";
const PMID = "18539917";

export async function checkClinicalTrials(): Promise<void> {
  // By the paper alone: the id as the query would make the registry ignore the pmid. Other trials cite the paper too (14
  // records on 2026-12-23), so the largest page is asked for, whatever the order.
  const { trials, total } = await searchTrials({ pmid: PMID, maxResults: 50 });
  const found = trials.find((t) => t.id === NCT_ID);
  expect(found, `a search by PMID did not return ${NCT_ID}`);
  expect(typeof total === "number", "the search has no total");
  expect(found.title && found.status === "COMPLETED", `${NCT_ID} has no title, or its status is ${found.status}`);
  expect(found.type === "INTERVENTIONAL", `${NCT_ID} is of type ${found.type}`);
  expect(found.hasResults, `${NCT_ID} is said to have no results`);
  expect(found.primaryOutcomes?.length, `${NCT_ID} has no primary outcome in the search`);
  expect(found.publications?.some((p) => p.pmid === PMID), `${NCT_ID} does not list PMID ${PMID}`);
  expect(found.dataDate, `${NCT_ID} has no data date`);

  const { trials: details, missing } = await fetchTrials({ ids: [NCT_ID] });
  const detail = details.find((t) => t.id === NCT_ID);
  expect(detail && missing.length === 0, `${NCT_ID} could not be fetched`);
  expect(detail.summary, `${NCT_ID} has no summary`);
  expect(detail.sponsor?.name, `${NCT_ID} has no sponsor`);
  expect(detail.eligibility?.criteria, `${NCT_ID} has no eligibility criteria`);
  expect(detail.primaryOutcomes?.length, `${NCT_ID} has no primary outcome`);
}
