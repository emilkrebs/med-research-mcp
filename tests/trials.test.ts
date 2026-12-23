/**
 * searchTrials and fetchTrials over ClinicalTrials.gov's API v2. The records are trimmed from the API's own (2026-12-23):
 * an interventional study with results, an observational one, an expanded-access record and a withdrawn study. The
 * requests are answered by a fake, so the suite stays offline.
 */

import { describe, expect, it, vi } from "vitest";
import type { AdapterHttp } from "../src/core/adapters/http.js";
import { errors } from "../src/core/errors.js";
import { ClinicalTrialsClient, fetchTrials, searchTrials, type TrialSearchInput } from "../src/core/index.js";
import type { RawStudy } from "../src/core/trials/parse.js";

const DATA_DATE = "2026-12-22";

const interventional: RawStudy = {
  protocolSection: {
    identificationModule: {
      nctId: "NCT05412004",
      orgStudyIdInfo: { id: "18357" },
      secondaryIdInfos: [{ id: "I8F-MC-GPI1" }, { id: "2021-004552-41" }],
      briefTitle: "A Study of Tirzepatide in Participants With Obstructive Sleep Apnea",
      officialTitle: "A Master Protocol to Investigate Tirzepatide Once Weekly",
      acronym: "SURMOUNT-OSA",
    },
    statusModule: {
      overallStatus: "COMPLETED",
      studyFirstSubmitDate: "2022-05-25",
      startDateStruct: { date: "2022-06-21" },
      primaryCompletionDateStruct: { date: "2024-03-12" },
      completionDateStruct: { date: "2024-03-29" },
      resultsFirstPostDateStruct: { date: "2025-04-30" },
      lastUpdatePostDateStruct: { date: "2025-04-30" },
    },
    sponsorCollaboratorsModule: { leadSponsor: { name: "Eli Lilly and Company", class: "INDUSTRY" } },
    descriptionModule: { briefSummary: "The purpose of this study is to evaluate tirzepatide." },
    conditionsModule: { conditions: ["Obstructive Sleep Apnea", "Obesity"] },
    designModule: {
      studyType: "INTERVENTIONAL",
      phases: ["PHASE3"],
      designInfo: { allocation: "RANDOMIZED", maskingInfo: { masking: "DOUBLE" } },
      enrollmentInfo: { count: 469, type: "ACTUAL" },
    },
    armsInterventionsModule: {
      armGroups: [
        { label: "Tirzepatide MTD_GPI1", type: "EXPERIMENTAL", description: "Once weekly.", interventionNames: ["Drug: Tirzepatide"] },
        { label: "Placebo_GPI1", type: "PLACEBO_COMPARATOR", interventionNames: ["Drug: Placebo"] },
      ],
      interventions: [
        { type: "DRUG", name: "Tirzepatide" },
        { type: "DRUG", name: "Placebo" },
        { type: "DRUG", name: "Placebo" },
      ],
    },
    outcomesModule: {
      primaryOutcomes: [{ measure: "Change From Baseline in AHI", description: "Events per hour.", timeFrame: "Baseline, Week 52" }],
      secondaryOutcomes: [{ measure: "Percent Change From Baseline in Body Weight", timeFrame: "Baseline, Week 52", description: "Not asked for." }],
    },
    eligibilityModule: { eligibilityCriteria: "Inclusion Criteria:\n\n* BMI ≥30", healthyVolunteers: false, sex: "ALL", minimumAge: "18 Years" },
    referencesModule: {
      references: [
        { pmid: "38912654", type: "DERIVED", citation: "Malhotra A, et al. N Engl J Med. 2024." },
        { pmid: "40774158", type: "RESULT", citation: "Kanu C, et al. Sleep Med. 2025." },
        { pmid: "11111111", type: "BACKGROUND", citation: "A background paper." },
        { type: "RESULT", citation: "A result without a PMID." },
      ],
    },
  },
  derivedSection: { miscInfoModule: { versionHolder: DATA_DATE } },
  hasResults: true,
};

const observational: RawStudy = {
  protocolSection: {
    identificationModule: { nctId: "NCT07176325", briefTitle: "Symptoms Associated With Creatine Monohydrate" },
    statusModule: {
      overallStatus: "COMPLETED",
      studyFirstSubmitDate: "2025-09-08",
      startDateStruct: { date: "2024-05-30" },
      lastUpdatePostDateStruct: { date: "2025-09-16" },
    },
    sponsorCollaboratorsModule: { leadSponsor: { name: "Vireo Systems, Inc.", class: "INDUSTRY" } },
    conditionsModule: { conditions: ["Side Effects of Creatine Monohydrate Dosing"] },
    designModule: { studyType: "OBSERVATIONAL", designInfo: {}, enrollmentInfo: { count: 24, type: "ACTUAL" } },
    armsInterventionsModule: { interventions: [{ type: "DIETARY_SUPPLEMENT", name: "Creatine Monohydrate" }] },
    outcomesModule: { primaryOutcomes: [{ measure: "Gastrointestinal distress", timeFrame: "28 days" }] },
  },
  derivedSection: { miscInfoModule: { versionHolder: DATA_DATE } },
  hasResults: false,
};

const expandedAccess: RawStudy = {
  protocolSection: {
    identificationModule: { nctId: "NCT07984756", briefTitle: "Individual Patient Expanded Access to CDX-101" },
    statusModule: { overallStatus: "AVAILABLE", studyFirstSubmitDate: "2026-11-28", lastUpdatePostDateStruct: { date: "2026-12-10" } },
    sponsorCollaboratorsModule: { leadSponsor: { name: "SunGlow Innovations LLC", class: "INDUSTRY" } },
    conditionsModule: { conditions: ["Advanced Solid Tumors"] },
    designModule: { studyType: "EXPANDED_ACCESS" },
    armsInterventionsModule: { interventions: [{ type: "DRUG", name: "Chlorine Dioxide Injection 2%" }] },
  },
  derivedSection: { miscInfoModule: { versionHolder: DATA_DATE } },
  hasResults: false,
};

const withdrawn: RawStudy = {
  protocolSection: {
    identificationModule: { nctId: "NCT03433651", briefTitle: "Creatine Monohydrate Use for Preventing Altitude Induced Depression" },
    statusModule: { overallStatus: "WITHDRAWN", whyStopped: "Unable to locate grant funding.", startDateStruct: { date: "2019-01" } },
    designModule: {
      studyType: "INTERVENTIONAL",
      phases: ["PHASE4"],
      designInfo: { allocation: "RANDOMIZED", maskingInfo: { masking: "DOUBLE" } },
      enrollmentInfo: { count: 0, type: "ACTUAL" },
    },
    referencesModule: { references: [{ pmid: "15939839", type: "BACKGROUND" }] },
  },
  hasResults: false,
};

/** A client whose requests are answered with `body` (or by it, when it is a function), and the URLs they were sent to. */
function clientFor(body: unknown | ((url: URL) => unknown)) {
  const urls: URL[] = [];
  const http: AdapterHttp = {
    async json<T>(url: string) {
      const sent = new URL(url);
      urls.push(sent);
      return (typeof body === "function" ? (body as (url: URL) => unknown)(sent) : body) as T;
    },
    async text() {
      throw new Error("not used");
    },
  };
  return { client: new ClinicalTrialsClient(http), urls };
}

/** The request a search sends, as its parameters. */
async function sent(input: TrialSearchInput): Promise<Record<string, string>> {
  const { client, urls } = clientFor({ studies: [], totalCount: 0 });
  await searchTrials(input, client);
  expect(urls).toHaveLength(1);
  expect(`${urls[0]!.origin}${urls[0]!.pathname}`).toBe("https://clinicaltrials.gov/api/v2/studies");
  return Object.fromEntries(urls[0]!.searchParams);
}

/** The INVALID_INPUT message of a call, which must have sent nothing. */
async function refusal(call: (client: ClinicalTrialsClient) => Promise<unknown>): Promise<string> {
  const { client, urls } = clientFor({ studies: [] });
  const error = await call(client).then(
    () => expect.fail("the call was accepted"),
    (err: { code: string; userMessage: string }) => err,
  );
  expect(error.code).toBe("INVALID_INPUT");
  expect(urls).toEqual([]);
  return error.userMessage;
}

describe("searchTrials requests", () => {
  it("sends the query by relevance, ten records, counted, and only the fields it reads", async () => {
    const params = await sent({ query: " creatine cognition " });
    expect(params).toMatchObject({ "query.term": "creatine cognition", sort: "@relevance", pageSize: "10", countTotal: "true" });
    expect(Object.keys(params).sort()).toEqual(["countTotal", "fields", "pageSize", "query.term", "sort"]);
    const fields = params.fields!.split(",");
    expect(fields).toEqual(expect.arrayContaining(["NCTId", "HasResults", "PrimaryOutcomeMeasure", "ReferencePMID", "VersionHolder"]));
    expect(params.fields).not.toMatch(/Contact|Official|Location|Description|Eligibility|Citation/);
  });

  it("sends the filters, the page token and the newest-first sort", async () => {
    const params = await sent({
      query: "creatine",
      status: ["recruiting", " COMPLETED ", "RECRUITING"],
      hasResults: false,
      type: "INTERVENTIONAL",
      startDate: { from: "2020", to: "2021-02" },
      sort: "date",
      maxResults: 500,
      pageToken: "abc",
    });
    expect(params).toMatchObject({
      "filter.overallStatus": "RECRUITING|COMPLETED",
      "filter.advanced": "AREA[HasResults]false AND AREA[StudyType]INTERVENTIONAL AND AREA[StartDate]RANGE[2020-01-01,2021-02-28]",
      sort: "StudyFirstPostDate:desc",
      pageSize: "50",
      pageToken: "abc",
    });
  });

  it("leaves an open end of the date range open", async () => {
    expect((await sent({ query: "x", startDate: { from: "2020-05" } }))["filter.advanced"]).toBe("AREA[StartDate]RANGE[2020-05-01,MAX]");
    expect((await sent({ query: "x", startDate: { to: "2020" } }))["filter.advanced"]).toBe("AREA[StartDate]RANGE[MIN,2020-12-31]");
  });

  it("looks up a PMID among the references, however it is written, with or without a query", async () => {
    for (const pmid of ["38912654", "PMID:38912654", " MED: 038912654 "]) {
      expect((await sent({ pmid }))["filter.advanced"], pmid).toBe("AREA[ReferencePMID]38912654");
    }
    const both = await sent({ query: "sleep", pmid: "38912654", hasResults: true });
    expect(both["query.term"]).toBe("sleep");
    expect(both["filter.advanced"]).toBe("AREA[ReferencePMID]38912654 AND AREA[HasResults]true");
  });

  it("passes ClinicalTrials.gov's own syntax and bracketed names on", async () => {
    for (const query of [
      "AREA[Title]creatine OR caffeine NOT (mice)",
      "AREA[StartDate]RANGE[2020-01-01,MAX]",
      "EXPANSION[None]creatine",
      '"[18F]FDG"',
      "NCT05412004",
    ]) {
      expect((await sent({ query }))["query.term"], query).toBe(query);
    }
  });

  it("refuses a PubMed field tag before asking, and says what to send instead", async () => {
    for (const query of [
      "creatine[tiab]",
      '"sleep apnea"[Title/Abstract]',
      "sleep apnea [ mh:noexp ]",
      "Kreider[au] creatine",
      "38912654[PMID]",
      "AREA[Title]creatine AND cognition[TIAB:~3]",
    ]) {
      const message = await refusal((client) => searchTrials({ query }, client));
      expect(message, query).toContain("PubMed field tag [");
      expect(message, query).toContain("Leave the tags out");
    }
  });

  it("refuses input that is no search, or that could add to a filter expression", async () => {
    const cases: [TrialSearchInput, string][] = [
      [{}, "Give a query, a pmid or both."],
      [{ query: "  ", pmid: "" }, "Give a query, a pmid or both."],
      [{ pmid: "PMC1234567" }, "is not a PMID"],
      [{ pmid: "1 OR AREA[HasResults]true" }, "is not a PMID"],
      [{ pmid: "0" }, "is not a PMID"],
      [{ query: "x", status: ["ongoing"] }, "Use ACTIVE_NOT_RECRUITING, COMPLETED"],
      [{ query: "x", type: "TRIAL" as never }, "Use INTERVENTIONAL"],
      [{ query: "x", startDate: { from: "2020-02-30" } }, "is not a date"],
      [{ query: "x", startDate: { to: "MAX] OR AREA[HasResults]true" } }, "is not a date"],
      [{ query: "x", startDate: { from: "2022", to: "2021" } }, "is after"],
      [{ query: "NCT05412004", type: "OBSERVATIONAL" }, "ignores every filter"],
      [{ query: "nct05412004, NCT07176325", status: ["COMPLETED"] }, "ignores every filter"],
      [{ query: "NCT05412004", pmid: "38912654" }, "ignores every filter"],
    ];
    for (const [input, expected] of cases) {
      expect(await refusal((client) => searchTrials(input, client)), JSON.stringify(input)).toContain(expected);
    }
  });
});

describe("searchTrials results", () => {
  const page = { studies: [interventional, observational, expandedAccess, withdrawn], totalCount: 40, nextPageToken: "next" };

  it("says how many matched, where the next page is, and whose data it is from when", async () => {
    const result = await searchTrials({ query: "creatine" }, clientFor(page).client);
    expect(result).toMatchObject({ total: 40, query: "creatine", nextPageToken: "next", source: "ClinicalTrials.gov", dataDate: DATA_DATE });
    expect(result).not.toHaveProperty("warnings");
    expect(result.trials.map((t) => t.id)).toEqual(["NCT05412004", "NCT07176325", "NCT07984756", "NCT03433651"]);
    // A later page comes without a count, and is the last one without a token.
    const later = await searchTrials({ pmid: "38912654", pageToken: "next" }, clientFor({ studies: [observational] }).client);
    expect(Object.keys(later)).toEqual(["trials", "source", "dataDate"]);
  });

  it("parses an interventional study, without descriptions, citations or background references", async () => {
    const [trial] = (await searchTrials({ query: "x" }, clientFor(page).client)).trials;
    expect(trial).toEqual({
      id: "NCT05412004",
      title: "A Study of Tirzepatide in Participants With Obstructive Sleep Apnea",
      acronym: "SURMOUNT-OSA",
      url: "https://clinicaltrials.gov/study/NCT05412004",
      status: "COMPLETED",
      type: "INTERVENTIONAL",
      phases: ["PHASE3"],
      allocation: "RANDOMIZED",
      masking: "DOUBLE",
      enrollment: { count: 469, type: "ACTUAL" },
      conditions: ["Obstructive Sleep Apnea", "Obesity"],
      interventions: ["Drug: Tirzepatide", "Drug: Placebo"],
      sponsor: { name: "Eli Lilly and Company", class: "INDUSTRY" },
      firstSubmitted: "2022-05-25",
      startDate: "2022-06-21",
      primaryCompletionDate: "2024-03-12",
      completionDate: "2024-03-29",
      resultsPosted: "2025-04-30",
      lastUpdated: "2025-04-30",
      hasResults: true,
      primaryOutcomes: [{ measure: "Change From Baseline in AHI", timeFrame: "Baseline, Week 52" }],
      publications: [
        { pmid: "38912654", type: "DERIVED" },
        { pmid: "40774158", type: "RESULT" },
      ],
      dataDate: DATA_DATE,
    });
  });

  it("lists the paper searched for by pmid with its type, also when the record only cites it as background", async () => {
    const found = async (input: { query?: string; pmid?: string }) =>
      (await searchTrials(input, clientFor({ studies: [interventional] }).client)).trials[0]!.publications;
    expect(await found({ pmid: "PMID:11111111" })).toContainEqual({ pmid: "11111111", type: "BACKGROUND" });
    expect(await found({ pmid: "38912654" })).toHaveLength(2);
    expect(await found({ query: "x" })).toHaveLength(2);
  });

  it("leaves out what a record does not hold", async () => {
    const [, observed, access, stopped] = (await searchTrials({ query: "x" }, clientFor(page).client)).trials;
    for (const key of ["phases", "allocation", "masking", "publications", "whyStopped", "acronym", "resultsPosted"]) {
      expect(observed, key).not.toHaveProperty(key);
    }
    expect(observed!.interventions).toEqual(["Dietary Supplement: Creatine Monohydrate"]);
    for (const key of ["startDate", "completionDate", "enrollment", "primaryOutcomes", "publications", "phases"]) {
      expect(access, key).not.toHaveProperty(key);
    }
    expect(access).toMatchObject({ status: "AVAILABLE", type: "EXPANDED_ACCESS", hasResults: false });
    // A withdrawn study's enrollment of 0 stays; a start date can be a month.
    expect(stopped).toMatchObject({ whyStopped: "Unable to locate grant funding.", enrollment: { count: 0, type: "ACTUAL" }, startDate: "2019-01" });
    for (const key of ["publications", "conditions", "interventions", "sponsor", "dataDate"]) expect(stopped, key).not.toHaveProperty(key);
  });

  it("explains an empty first page instead of leaving a bare 0", async () => {
    const empty = () => clientFor({ studies: [], totalCount: 0 }).client;
    const warning = async (input: TrialSearchInput) => (await searchTrials(input, empty())).warnings?.join() ?? "";
    expect(await warning({ query: "creatine sleep" })).toContain("this does not show that no trial exists");
    expect(await warning({ query: "38912654" })).toContain('"38912654" was searched as a word: pass a PubMed id as pmid.');
    expect(await warning({ pmid: "38912654" })).toContain("No ClinicalTrials.gov record lists PMID 38912654");
    expect(await warning({ pmid: "38912654", hasResults: true })).toContain("fewer filters");
    expect(await searchTrials({ query: "x" }, empty())).toMatchObject({ trials: [], total: 0 });
    // A later page that happens to be empty says nothing.
    expect(await warning({ query: "x", pageToken: "t" })).toBe("");
  });

  it("turns the registry's 400 into INVALID_INPUT, with what can be wrong", async () => {
    const refused = () =>
      clientFor(() => {
        throw errors.network("ClinicalTrials.gov returned HTTP 400", 400);
      }).client;
    await expect(searchTrials({ query: "creatine (" }, refused())).rejects.toMatchObject({
      code: "INVALID_INPUT",
      userMessage: expect.stringContaining("parentheses and quotes must balance"),
    });
    await expect(searchTrials({ query: "creatine" }, refused())).rejects.toMatchObject({ userMessage: expect.not.stringContaining("pageToken") });
    await expect(searchTrials({ pmid: "38912654", pageToken: "old" }, refused())).rejects.toMatchObject({
      userMessage: "ClinicalTrials.gov refused this search (HTTP 400). The pageToken must be the nextPageToken of this same search; leave it out to start again.",
    });
  });

  it("passes other failures on, and rejects an answer that holds no studies", async () => {
    const down = clientFor(() => {
      throw errors.network("ClinicalTrials.gov returned HTTP 503", 503);
    });
    await expect(searchTrials({ query: "x" }, down.client)).rejects.toMatchObject({ code: "NETWORK_ERROR" });
    await expect(searchTrials({ query: "x" }, clientFor({ message: "?" }).client)).rejects.toMatchObject({ code: "PARSE_FAILURE" });
  });
});

describe("fetchTrials", () => {
  it("asks once for the ids, trimmed, upper-cased and each once, and answers in their order", async () => {
    const { client, urls } = clientFor({ studies: [interventional, observational] });
    const result = await fetchTrials({ ids: [" nct07176325 ", "NCT05412004", "NCT99999999", "NCT07176325"] }, client);
    expect(urls).toHaveLength(1);
    expect(Object.fromEntries(urls[0]!.searchParams)).toMatchObject({ "filter.ids": "NCT07176325,NCT05412004,NCT99999999", pageSize: "3" });
    expect(urls[0]!.searchParams.get("fields")!.split(",")).toEqual(expect.arrayContaining(["EligibilityCriteria", "NCTIdAlias", "ReferenceCitation"]));
    expect(result.trials.map((t) => t.id)).toEqual(["NCT07176325", "NCT05412004"]);
    expect(result).toMatchObject({ missing: ["NCT99999999"], source: "ClinicalTrials.gov" });
    expect(result).not.toHaveProperty("warnings");
  });

  it("returns the primary outcomes with descriptions, the others without, the arms, the eligibility and every reference", async () => {
    const [trial] = (await fetchTrials({ ids: ["NCT05412004"] }, clientFor({ studies: [interventional] }).client)).trials;
    expect(trial).toMatchObject({
      officialTitle: "A Master Protocol to Investigate Tirzepatide Once Weekly",
      summary: "The purpose of this study is to evaluate tirzepatide.",
      otherIds: ["18357", "I8F-MC-GPI1", "2021-004552-41"],
      arms: [
        { label: "Tirzepatide MTD_GPI1", type: "EXPERIMENTAL", description: "Once weekly.", interventions: ["Drug: Tirzepatide"] },
        { label: "Placebo_GPI1", type: "PLACEBO_COMPARATOR", interventions: ["Drug: Placebo"] },
      ],
      primaryOutcomes: [{ measure: "Change From Baseline in AHI", timeFrame: "Baseline, Week 52", description: "Events per hour." }],
      eligibility: { criteria: "Inclusion Criteria:\n\n* BMI ≥30", sex: "ALL", minimumAge: "18 Years", healthyVolunteers: false },
    });
    expect(trial!.secondaryOutcomes).toEqual([{ measure: "Percent Change From Baseline in Body Weight", timeFrame: "Baseline, Week 52" }]);
    expect(trial!.publications).toHaveLength(4);
    expect(trial!.publications![2]).toEqual({ pmid: "11111111", type: "BACKGROUND" });
    expect(trial!.publications![3]).toEqual({ type: "RESULT", citation: "A result without a PMID." });
    expect(trial).not.toHaveProperty("otherOutcomes");
    expect(trial!.eligibility).not.toHaveProperty("maximumAge");
    const [access] = (await fetchTrials({ ids: ["NCT07984756"] }, clientFor({ studies: [expandedAccess] }).client)).trials;
    for (const key of ["arms", "eligibility", "secondaryOutcomes", "summary", "otherIds"]) expect(access, key).not.toHaveProperty(key);
  });

  it("returns a record asked for by an alias, once, and says so", async () => {
    const record: RawStudy = {
      protocolSection: { identificationModule: { nctId: "NCT04173273", nctIdAliases: ["NCT05033340"], briefTitle: "T" } },
    };
    const result = await fetchTrials({ ids: ["NCT05033340", "NCT04173273"] }, clientFor({ studies: [record] }).client);
    expect(result.trials.map((t) => t.id)).toEqual(["NCT04173273"]);
    expect(result.missing).toEqual([]);
    expect(result.warnings).toEqual(["NCT05033340 is an alias of NCT04173273, whose record is returned."]);
  });

  it("never returns contacts, officials or locations, nor an e-mail address in the free text", async () => {
    const chatty = structuredClone(interventional) as RawStudy & { protocolSection: Record<string, unknown> };
    chatty.protocolSection.contactsLocationsModule = {
      centralContacts: [{ name: "Jane Roe", phone: "555-0100", email: "jane@example.org" }],
      overallOfficials: [{ name: "John Roe" }],
      locations: [{ facility: "Example Clinic", city: "Springfield" }],
    };
    chatty.protocolSection.descriptionModule = { briefSummary: "Write to first.last\\_name@uni.example.ac.uk, or see the registry." };
    const result = await fetchTrials({ ids: ["NCT05412004"] }, clientFor({ studies: [chatty] }).client);
    const printed = JSON.stringify(result);
    for (const secret of ["Roe", "555-0100", "@", "Springfield", "Example Clinic"]) expect(printed, secret).not.toContain(secret);
    expect(result.trials[0]!.summary).toBe("Write to [e-mail removed], or see the registry.");
  });

  it("refuses an id that is none, naming it, and more than 10", async () => {
    for (const bad of ["ISRCTN12345678", "NCT123", "NCT00000000", "NCT05412004,NCT07176325", ""]) {
      const message = await refusal((client) => fetchTrials({ ids: ["NCT05412004", bad] }, client));
      expect(message, bad).toContain(`Not a ClinicalTrials.gov id: ${JSON.stringify(bad)}`);
    }
    const many = Array.from({ length: 11 }, (_, i) => `NCT${String(i + 1).padStart(8, "0")}`);
    expect(await refusal((client) => fetchTrials({ ids: many }, client))).toContain("Give 1 to 10 NCT ids (got 11)");
    expect(await refusal((client) => fetchTrials({ ids: [] }, client))).toContain("Give 1 to 10 NCT ids (got 0)");
  });
});

describe("ClinicalTrialsClient over the network", () => {
  /** Stub fetch with `answer`, on a fake clock; returns when each request went out. */
  function stubFetch(answer: (url: URL, attempt: number) => Response) {
    vi.useFakeTimers();
    const times: number[] = [];
    const headers: Record<string, string>[] = [];
    const started = Date.now();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string, init: { headers: Record<string, string> }) => {
        times.push(Date.now() - started);
        headers.push(init.headers);
        return answer(new URL(input), times.length);
      }),
    );
    return { times, headers };
  }
  const restore = () => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  };

  it("sends one request at a time, at least 1.2 s apart, and names itself", async () => {
    const { times, headers } = stubFetch(() => new Response(JSON.stringify({ studies: [] })));
    try {
      const client = new ClinicalTrialsClient();
      const calls = Promise.all([1, 2, 3].map(() => searchTrials({ query: "x" }, client)));
      await vi.runAllTimersAsync();
      await calls;
      expect(times).toEqual([0, 1200, 2400]);
      expect(headers[0]!["User-Agent"]).toContain("med-research-mcp/");
    } finally {
      restore();
    }
  });

  it("waits out a 429, and keeps the spacing for the retry", async () => {
    const { times } = stubFetch((_url, attempt) =>
      attempt === 1 ? new Response("", { status: 429, headers: { "retry-after": "1" } }) : new Response(JSON.stringify({ studies: [] })),
    );
    try {
      const call = searchTrials({ query: "x" }, new ClinicalTrialsClient());
      await vi.runAllTimersAsync();
      await expect(call).resolves.toMatchObject({ trials: [] });
      expect(times).toEqual([0, 1200]);
    } finally {
      restore();
    }
  });

  it("reads a 400 of the registry as a search to correct", async () => {
    stubFetch(() => new Response("Error parsing query in Other terms", { status: 400 }));
    try {
      const call = expect(searchTrials({ query: "creatine (" }, new ClinicalTrialsClient())).rejects.toMatchObject({ code: "INVALID_INPUT" });
      await vi.runAllTimersAsync();
      await call;
    } finally {
      restore();
    }
  });
});
