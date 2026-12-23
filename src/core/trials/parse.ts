/**
 * A study of ClinicalTrials.gov's API v2 as a {@link Trial}.
 *
 * Records differ by what they are: an observational study has no phases and an empty `designInfo` (NCT07176325), an
 * expanded-access record has no start date, enrollment or outcomes (NCT07984756), and a date can be a month only
 * (NCT01164020: "2010-08") (all checked 2026-12-23). So every part is optional, and what holds nothing is left out.
 *
 * Only the fields named in {@link SEARCH_FIELDS} and {@link DETAIL_FIELDS} are requested, and only those are read:
 * contacts, officials and locations are never asked for. The registrants' free text is passed on as written (with its
 * markdown escapes), except that an e-mail address in it is replaced.
 */

import type { Trial, TrialDetail, TrialEligibility, TrialOutcome, TrialPublication } from "./types.js";

/** The `fields` of a search: what {@link parseTrial} reads. */
export const SEARCH_FIELDS = [
  "NCTId",
  "BriefTitle",
  "Acronym",
  "OverallStatus",
  "WhyStopped",
  "StudyType",
  "Phase",
  "DesignAllocation",
  "DesignMasking",
  "EnrollmentCount",
  "EnrollmentType",
  "Condition",
  "InterventionType",
  "InterventionName",
  "LeadSponsorName",
  "LeadSponsorClass",
  "StudyFirstSubmitDate",
  "StartDate",
  "PrimaryCompletionDate",
  "CompletionDate",
  "ResultsFirstPostDate",
  "LastUpdatePostDate",
  "HasResults",
  "PrimaryOutcomeMeasure",
  "PrimaryOutcomeTimeFrame",
  "ReferencePMID",
  "ReferenceType",
  "VersionHolder",
];

/**
 * The `fields` of a fetch: those of a search, and what {@link parseTrialDetail} adds. Secondary and other outcomes come
 * without their descriptions: a record can have dozens (NCT04173273 has 68 secondary ones, and printed at 68,000
 * characters with their descriptions, 2026-12-23), and the measure and time frame are what a paper is compared with.
 */
export const DETAIL_FIELDS = [
  ...SEARCH_FIELDS,
  "NCTIdAlias",
  "OfficialTitle",
  "BriefSummary",
  "OrgStudyId",
  "SecondaryId",
  "ArmGroupLabel",
  "ArmGroupType",
  "ArmGroupDescription",
  "ArmGroupInterventionName",
  "PrimaryOutcomeDescription",
  "SecondaryOutcomeMeasure",
  "SecondaryOutcomeTimeFrame",
  "OtherOutcomeMeasure",
  "OtherOutcomeTimeFrame",
  "EligibilityCriteria",
  "Sex",
  "MinimumAge",
  "MaximumAge",
  "HealthyVolunteers",
  "ReferenceCitation",
];

interface RawOutcome {
  measure?: string;
  timeFrame?: string;
  description?: string;
}

interface RawDate {
  date?: string;
}

/** A study as the API sends it, with the parts read here. */
export interface RawStudy {
  protocolSection?: {
    identificationModule?: {
      nctId?: string;
      nctIdAliases?: string[];
      orgStudyIdInfo?: { id?: string };
      secondaryIdInfos?: { id?: string }[];
      briefTitle?: string;
      officialTitle?: string;
      acronym?: string;
    };
    statusModule?: {
      overallStatus?: string;
      whyStopped?: string;
      studyFirstSubmitDate?: string;
      startDateStruct?: RawDate;
      primaryCompletionDateStruct?: RawDate;
      completionDateStruct?: RawDate;
      resultsFirstPostDateStruct?: RawDate;
      lastUpdatePostDateStruct?: RawDate;
    };
    sponsorCollaboratorsModule?: { leadSponsor?: { name?: string; class?: string } };
    descriptionModule?: { briefSummary?: string };
    conditionsModule?: { conditions?: string[] };
    designModule?: {
      studyType?: string;
      phases?: string[];
      designInfo?: { allocation?: string; maskingInfo?: { masking?: string } };
      enrollmentInfo?: { count?: number; type?: "ACTUAL" | "ESTIMATED" };
    };
    armsInterventionsModule?: {
      armGroups?: { label?: string; type?: string; description?: string; interventionNames?: string[] }[];
      interventions?: { type?: string; name?: string }[];
    };
    outcomesModule?: { primaryOutcomes?: RawOutcome[]; secondaryOutcomes?: RawOutcome[]; otherOutcomes?: RawOutcome[] };
    eligibilityModule?: {
      eligibilityCriteria?: string;
      sex?: string;
      minimumAge?: string;
      maximumAge?: string;
      healthyVolunteers?: boolean;
    };
    referencesModule?: { references?: { pmid?: string; type?: string; citation?: string }[] };
  };
  derivedSection?: { miscInfoModule?: { versionHolder?: string } };
  hasResults?: boolean;
}

/** The references a search keeps: the registrant's results, and publications that name the study; not the background. */
const SEARCH_REFERENCE_TYPES: ReadonlySet<string> = new Set(["RESULT", "DERIVED"]);

/** An e-mail address, as free text holds one (markdown escapes a "_" in it with a backslash). */
const EMAIL = /[\w.%+\\-]+@[\w\\-]+(?:\.[\w\\-]+)*\.[A-Za-z]{2,}/g;

/** A string of the record, trimmed and without e-mail addresses; undefined when there is none. */
function text(value: string | undefined): string | undefined {
  return value?.replace(EMAIL, "[e-mail removed]").trim() || undefined;
}

/** The strings of a list, each once; undefined when there are none. */
function texts(values: (string | undefined)[] | undefined): string[] | undefined {
  const found = [...new Set((values ?? []).map(text).filter((value): value is string => value !== undefined))];
  return found.length > 0 ? found : undefined;
}

/** The object without the keys that hold nothing (undefined, or an empty list or object), in the order written. */
function present<T extends object>(value: T): T {
  return Object.fromEntries(
    Object.entries(value).filter(([, v]) => v !== undefined && !(typeof v === "object" && v !== null && Object.keys(v).length === 0)),
  ) as T;
}

/** "DIETARY_SUPPLEMENT" → "Dietary Supplement", as the registry writes a type before an arm's intervention name. */
function typeName(type: string): string {
  return type
    .toLowerCase()
    .split("_")
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

function interventionName({ type, name }: { type?: string; name?: string }): string | undefined {
  const given = text(name);
  return given && type ? `${typeName(type)}: ${given}` : given;
}

function outcomes(raw: RawOutcome[] | undefined, withDescription: boolean): TrialOutcome[] {
  return (raw ?? []).flatMap((outcome) => {
    const measure = text(outcome.measure);
    if (!measure) return [];
    const description = withDescription ? text(outcome.description) : undefined;
    return [present({ measure, timeFrame: text(outcome.timeFrame), description })];
  });
}

/**
 * Every reference for a detail, with its citation when it has no PMID to look it up by (NCT00000620 has 128 references);
 * for a search, the PMIDs of those of {@link SEARCH_REFERENCE_TYPES} and of `searched`, the paper the search was for, of
 * whatever type: a BACKGROUND one says that the record cites the paper and need not be the trial it reports.
 */
function publications(study: RawStudy, detail: boolean, searched?: string): TrialPublication[] {
  return (study.protocolSection?.referencesModule?.references ?? []).flatMap(({ pmid, type, citation }) => {
    if (!detail && !(pmid && (pmid === searched || (type && SEARCH_REFERENCE_TYPES.has(type))))) return [];
    const publication = present({ pmid: text(pmid), type: text(type), citation: detail && !pmid ? text(citation) : undefined });
    return Object.keys(publication).length > 0 ? [publication] : [];
  });
}

/** The fields a search and a fetch share; `detail` adds the outcomes' descriptions and every reference. Undefined for a study with no id. */
function parseStudy(study: RawStudy, detail: boolean, searched?: string): Trial | undefined {
  const section = study.protocolSection ?? {};
  const { identificationModule: ids, statusModule: status, designModule: design } = section;
  const id = ids?.nctId;
  if (!id) return undefined;
  const sponsor = section.sponsorCollaboratorsModule?.leadSponsor;
  const sponsorName = text(sponsor?.name);
  const enrollment = design?.enrollmentInfo;
  return present<Trial>({
    id,
    title: text(ids.briefTitle) ?? text(ids.officialTitle) ?? id,
    acronym: text(ids.acronym),
    url: `https://clinicaltrials.gov/study/${id}`,
    status: status?.overallStatus ?? "",
    whyStopped: text(status?.whyStopped),
    type: design?.studyType,
    phases: design?.phases,
    allocation: design?.designInfo?.allocation,
    masking: design?.designInfo?.maskingInfo?.masking,
    // A withdrawn study's count is 0, which is its answer.
    enrollment: enrollment?.count === undefined ? undefined : present({ count: enrollment.count, type: enrollment.type }),
    conditions: texts(section.conditionsModule?.conditions),
    interventions: texts(section.armsInterventionsModule?.interventions?.map(interventionName)),
    sponsor: sponsorName ? present({ name: sponsorName, class: sponsor?.class }) : undefined,
    firstSubmitted: status?.studyFirstSubmitDate,
    startDate: status?.startDateStruct?.date,
    primaryCompletionDate: status?.primaryCompletionDateStruct?.date,
    completionDate: status?.completionDateStruct?.date,
    resultsPosted: status?.resultsFirstPostDateStruct?.date,
    lastUpdated: status?.lastUpdatePostDateStruct?.date,
    hasResults: study.hasResults === true,
    primaryOutcomes: outcomes(section.outcomesModule?.primaryOutcomes, detail),
    publications: publications(study, detail, searched),
    dataDate: study.derivedSection?.miscInfoModule?.versionHolder,
  });
}

/** A study as a search returns it; `searched` is the PMID searched for, if one was. */
export function parseTrial(study: RawStudy, searched?: string): Trial | undefined {
  return parseStudy(study, false, searched);
}

function eligibility(study: RawStudy): TrialEligibility {
  const { eligibilityCriteria, sex, minimumAge, maximumAge, healthyVolunteers } = study.protocolSection?.eligibilityModule ?? {};
  return present({ criteria: text(eligibilityCriteria), sex, minimumAge, maximumAge, healthyVolunteers });
}

/** A study as a fetch by id returns it. */
export function parseTrialDetail(study: RawStudy): TrialDetail | undefined {
  const trial = parseStudy(study, true);
  if (!trial) return undefined;
  const section = study.protocolSection ?? {};
  const ids = section.identificationModule;
  const arms = (section.armsInterventionsModule?.armGroups ?? []).flatMap((arm) => {
    const label = text(arm.label);
    if (!label) return [];
    return [present({ label, type: arm.type, description: text(arm.description), interventions: texts(arm.interventionNames) })];
  });
  return present<TrialDetail>({
    ...trial,
    officialTitle: text(ids?.officialTitle),
    summary: text(section.descriptionModule?.briefSummary),
    otherIds: texts([ids?.orgStudyIdInfo?.id, ...(ids?.secondaryIdInfos ?? []).map((other) => other.id)]),
    arms,
    secondaryOutcomes: outcomes(section.outcomesModule?.secondaryOutcomes, false),
    otherOutcomes: outcomes(section.outcomesModule?.otherOutcomes, false),
    eligibility: eligibility(study),
  });
}
