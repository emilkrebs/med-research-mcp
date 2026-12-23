/**
 * Trial registrations, as ClinicalTrials.gov holds them. A registration says what a study planned and where it stands; it
 * is not evidence of an effect. So it has no study type, design tier or flags, and never appears in a literature search:
 * the grader (../grader.ts) reads publications only.
 */

/** The overall statuses of a study: the `Status` enum of https://clinicaltrials.gov/api/oas/v2 (checked 2026-12-23). */
export const TRIAL_STATUSES = [
  "ACTIVE_NOT_RECRUITING",
  "COMPLETED",
  "ENROLLING_BY_INVITATION",
  "NOT_YET_RECRUITING",
  "RECRUITING",
  "SUSPENDED",
  "TERMINATED",
  "WITHDRAWN",
  "AVAILABLE",
  "NO_LONGER_AVAILABLE",
  "TEMPORARILY_NOT_AVAILABLE",
  "APPROVED_FOR_MARKETING",
  "WITHHELD",
  "UNKNOWN",
] as const;
export type TrialStatus = (typeof TRIAL_STATUSES)[number];

/** The kinds of study: the `StudyType` enum of the same specification. */
export const TRIAL_TYPES = ["INTERVENTIONAL", "OBSERVATIONAL", "EXPANDED_ACCESS"] as const;
export type TrialType = (typeof TRIAL_TYPES)[number];

export interface TrialOutcome {
  measure: string;
  timeFrame?: string;
  /** Given by {@link TrialDetail} only, and for the primary outcomes only. */
  description?: string;
}

export interface TrialPublication {
  pmid?: string;
  /** How the record lists it: "BACKGROUND", "RESULT" or "DERIVED". */
  type?: string;
  /** Given by {@link TrialDetail} only, for a reference without a PMID. */
  citation?: string;
}

/** One registration, as a search returns it. A part the record does not hold is left out. */
export interface Trial {
  /** The NCT id, "NCT" and 8 digits. */
  id: string;
  title: string;
  acronym?: string;
  /** The record's page on clinicaltrials.gov. */
  url: string;
  /** The overall status as the registry gives it, e.g. "COMPLETED" (see {@link TRIAL_STATUSES}). */
  status: string;
  whyStopped?: string;
  /** "INTERVENTIONAL", "OBSERVATIONAL" or "EXPANDED_ACCESS". */
  type?: string;
  phases?: string[];
  allocation?: string;
  masking?: string;
  enrollment?: { count: number; type?: "ACTUAL" | "ESTIMATED" };
  conditions?: string[];
  /** "Drug: Aspirin" style, each once. */
  interventions?: string[];
  sponsor?: { name: string; class?: string };
  /** Dates are as registered: YYYY-MM-DD, or YYYY-MM where the registry has no day. */
  firstSubmitted?: string;
  startDate?: string;
  primaryCompletionDate?: string;
  completionDate?: string;
  /** When results were first posted on the registry page; the results themselves are not read. */
  resultsPosted?: string;
  lastUpdated?: string;
  hasResults: boolean;
  /** As the current version of the record has them: the API gives no earlier ones. */
  primaryOutcomes?: TrialOutcome[];
  /** In a search, only RESULT and DERIVED references that have a PMID, and the paper searched for by `pmid`, of any type. */
  publications?: TrialPublication[];
  /** The date ClinicalTrials.gov processed the data (its terms ask that it be shown with the data). */
  dataDate?: string;
}

export interface TrialArm {
  label: string;
  type?: string;
  description?: string;
  interventions?: string[];
}

export interface TrialEligibility {
  criteria?: string;
  sex?: string;
  minimumAge?: string;
  maximumAge?: string;
  healthyVolunteers?: boolean;
}

/** One registration, as a fetch by id returns it: every reference, and what a search leaves out. */
export interface TrialDetail extends Trial {
  officialTitle?: string;
  summary?: string;
  /** The sponsor's own id and the ids of other registries and funders. */
  otherIds?: string[];
  arms?: TrialArm[];
  secondaryOutcomes?: TrialOutcome[];
  otherOutcomes?: TrialOutcome[];
  eligibility?: TrialEligibility;
}

export interface TrialSearchInput {
  /** Words, all required; upper-case OR and NOT, parentheses, quotes and AREA[...] expressions are ClinicalTrials.gov's. */
  query?: string;
  /** A PMID: only the registrations that list it among their references. At least one of `query` and `pmid` is required. */
  pmid?: string;
  /** Overall statuses to keep (see {@link TRIAL_STATUSES}). */
  status?: string[];
  hasResults?: boolean;
  type?: TrialType;
  /** The study's start date: YYYY-MM-DD, YYYY-MM or YYYY. */
  startDate?: { from?: string; to?: string };
  /** "relevance" (default), or "date": the most recently first-posted registration first. */
  sort?: "relevance" | "date";
  /** Records of a page. Default 10, max 50. */
  maxResults?: number;
  /** The `nextPageToken` of the previous page, with the same other input. */
  pageToken?: string;
}

export interface TrialSearchOutput {
  trials: Trial[];
  /** The number of matching records. ClinicalTrials.gov counts for the first page only, so a later page has none. */
  total?: number;
  query?: string;
  nextPageToken?: string;
  source: "ClinicalTrials.gov";
  dataDate?: string;
  warnings?: string[];
}

export interface TrialFetchInput {
  /** 1 to 10 NCT ids. */
  ids: string[];
}

export interface TrialFetchOutput {
  /** In the order of the ids asked for. */
  trials: TrialDetail[];
  /** The ids ClinicalTrials.gov has no record of. */
  missing: string[];
  source: "ClinicalTrials.gov";
  warnings?: string[];
}
