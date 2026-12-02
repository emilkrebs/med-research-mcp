/** What the records say about the article's standing, to open a result's warning: retracted, a notice, an expression of concern. */

import { classifyDesign } from "../grader.js";
import { isPmid } from "../ids.js";
import type { Article, CorrectionType, RecordFlag } from "../types.js";
import { isDoiRoute, type Source } from "./sources.js";
import { joinNotes } from "./warning.js";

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

/** What is said with a text served without its record, found through the entry for its PMID (see `pointerKey`). */
export const UNCHECKED_NOTE = "PubMed couldn't be reached, so the paper's retraction and correction status wasn't checked.";

/** The flags that open the warning, in the order it names them, as the warning writes them. */
const STANDING_LABELS: Partial<Record<RecordFlag, string>> = {
  retracted: "RETRACTED",
  notice: "NOTICE",
  "expression-of-concern": "EXPRESSION OF CONCERN",
};

/** Which of the flags the warning opens with (see {@link standingNote}) the records carry, in that order. */
function standingFlags(records: readonly (Article | null | undefined)[]): RecordFlag[] {
  const flags = records.filter((r): r is Article => Boolean(r)).flatMap((record) => classifyDesign(record).flags);
  return (Object.keys(STANDING_LABELS) as RecordFlag[]).filter((flag) => flags.includes(flag));
}

/** The notice kinds a notice record's publication types name, with the grader's NOTICE types (grader.ts). */
const NOTICE_KINDS: readonly [RegExp, string][] = [
  [/retraction/i, "a retraction notice"],
  [/expression of concern/i, "an expression of concern"],
  [/erratum/i, "an erratum"],
];

/**
 * What the records of an article say about its standing, to open the warning: retracted, a notice about another
 * paper, or an expression of concern. It is what the records say and no more: the flags are those of
 * literature_search (classifyDesign), so "retracted" is NLM's "Retracted Publication" type, a "Retraction in"
 * link, or a publisher's "RETRACTED:" title marker. A retraction one record has counts for the paper, as in
 * mergeDuplicate. undefined when no record is known or none is flagged.
 *
 * Whether a record shows a flag depends on what the record has. Checked 2026-11-16: PubMed's esummary for
 * PMID 33247380 has the "Retracted Publication" type and a "Retraction in" reference (to PMID 38512453), while
 * for PMID 27578231 it has no type that marks its expression of concern, only an "Expression of concern in"
 * reference (to PMID 42781840). NcbiClient.esummary reads those references as `corrections` (see LINK_TYPES in
 * adapters/corrections.ts), so both show from esummary alone, with the notice's id. Europe PMC's `core` records have
 * "Retracted Publication" in pubTypeList and the link, with the notice's id, in commentCorrectionList.
 */
export function standingNote(records: readonly (Article | null | undefined)[]): string | undefined {
  const graded = records.filter((r): r is Article => Boolean(r)).map((record) => ({ record, flags: classifyDesign(record).flags }));
  const having = (flag: RecordFlag): Article[] => graded.filter((g) => g.flags.includes(flag)).map((g) => g.record);
  /**
   * The notices that the records flagged `flag` link to by `type`, each named once, by database and id, as
   * literature_fetch takes them. A PMID is one notice whichever database's copy of the article names it (a Europe PMC
   * MEDLINE record's id is its PMID), so it is "pubmed <PMID>" and never the copy's own database: which copies are known
   * doesn't change the list. Any other id (a preprint's PPR…, a PMC… id) is the database's own, and is named with it.
   */
  const linked = (flag: RecordFlag, type: CorrectionType): string => {
    const ids = having(flag).flatMap((r) =>
      (r.corrections ?? []).filter((c) => c.type === type && c.id).map((c) => `${isPmid(c.id!) ? "pubmed" : (r.database ?? "pubmed")} ${c.id}`),
    );
    const unique = [...new Set(ids)];
    return unique.length > 0 ? ` Linked notice${unique.length > 1 ? "s" : ""}: ${unique.join(", ")} (literature_fetch).` : "";
  };

  const notes: string[] = [];
  if (having("retracted").length > 0) {
    notes.push(`RETRACTED: this record is flagged "retracted" (as in literature_search): do not use its findings as evidence.${linked("retracted", "RetractionIn")}`);
  }
  const notices = having("notice");
  if (notices.length > 0) {
    // The classifier's own view of a record's types: NLM's and a Europe PMC record's article types (JATS "retraction").
    const typesOf = (r: Article): string[] => [...r.publicationTypes, ...(r.articleTypes ?? [])];
    const kinds = NOTICE_KINDS.filter(([kind]) => notices.some((r) => typesOf(r).some((t) => kind.test(t)))).map(([, name]) => name);
    notes.push(`NOTICE: this record is ${kinds.length > 0 ? kinds.join(" and ") : "a notice"} (flag "notice"), not a study: its text is no evidence for a claim.`);
  }
  if (having("expression-of-concern").length > 0) {
    notes.push(`EXPRESSION OF CONCERN: one is linked to this record (flag "expression-of-concern"): read the notice before relying on its findings.${linked("expression-of-concern", "ExpressionOfConcernIn")}`);
  }
  return joinNotes(...notes);
}

/** What a call knows when it writes the warning's opening, besides the source of the text. */
interface StandingEvidence {
  /** The id as the result names it. */
  id: string;
  /** Whether the id names an article of its own (a record's key, as against an id of no shape that arrived with a DOI). */
  idNamesRecord: boolean;
  /** The records of the id: the summary that resolved it, those looked up on the way, those cached. */
  ofId: readonly (Article | null)[];
  /** The records of the DOI: those looked up by it, those cached. */
  ofDoi: readonly Article[];
  /** The DOI the text is looked for by. */
  doi: string | undefined;
  /** Whether the DOI is not known to be the id's own (see `FulltextCall.doiUnconfirmed`). */
  doiUnconfirmed: boolean;
  /** Whether Europe PMC has answered the lookup of the DOI's record, with a record or with none. */
  doiAnswered: boolean;
  /** Where the text starts: not 0 for a later part of a text, which asks for no record. */
  offset: number;
}

/**
 * The warning's first words: what the records say about the article's standing (see {@link standingNote}). The text of
 * a `source` is the article of the id for Europe PMC's (by the id's PMCID) and ChinaRxiv's: the records of the id
 * speak for it, and the DOI's never do. A text of the DOI (Unpaywall, proxy, direct) is the id's only while the DOI
 * is: otherwise only the records looked up by the DOI speak for it. The abstract returned in place of a text (no
 * source) is the id's, and the routes that found no text were those of the DOI: the records of the id speak for the
 * abstract, and those of the DOI too while no record of the id confirms it. That holds whatever the id is: a PMID
 * whose record is missing or has no DOI, a PMCID, an id of no record at all.
 *
 * Two things are said where the DOI's records are in play. On the fallback, whose abstract is the id's, when the id
 * names an article of its own, which may be another than the DOI's, a flag that only the DOI's record has is said to be
 * the DOI's paper's, naming the flag when the id's record has others (a text of the DOI is that paper's, and needs no
 * saying). And when the DOI's record was not read (it came late, or the request failed; Europe PMC's answer that it has
 * none is an answer), the warning says that the paper's standing wasn't checked, as for a PMID's text served without
 * its record. Not for the later parts of a text, which ask for no record.
 *
 * `more` are records the caller read itself, which speak for the id.
 */
export function standingWarning(evidence: StandingEvidence, source: Source | undefined, more: readonly (Article | undefined)[]): string | undefined {
  const { id, idNamesRecord, ofDoi, doi, doiUnconfirmed, doiAnswered, offset } = evidence;
  const doiRoute = isDoiRoute(source);
  const doiSpeaks = doiRoute || (source === undefined && doiUnconfirmed);
  const ofId = doiRoute && doiUnconfirmed ? [] : evidence.ofId;
  const flagged = standingNote([...ofId, ...(doiSpeaks ? ofDoi : []), ...more]);
  // Flags that only the DOI's record has, while the id names an article that no record has shown to be the DOI's. A flag the
  // id's own record has too is not the DOI's alone (the two may be one paper, or two), so only the others are named.
  const nameable = source === undefined && doiUnconfirmed && idNamesRecord;
  const idFlags = nameable ? standingFlags([...ofId, ...more]) : [];
  const doiOnly = nameable ? standingFlags(ofDoi).filter((flag) => !idFlags.includes(flag)) : [];
  const named =
    flagged !== undefined && doiOnly.length > 0
      ? `${flagged} ${
          idFlags.length === 0
            ? `It is the paper of doi ${doi} that is flagged;`
            : `The ${doiOnly.map((flag) => STANDING_LABELS[flag]).join(" and ")} flag${doiOnly.length > 1 ? "s belong" : " belongs"} to the paper of doi ${doi};`
        } no record of ${id} confirms that DOI.`
      : flagged;
  const unchecked =
    doiSpeaks && doiUnconfirmed && offset === 0 && ofDoi.length === 0 && !doiAnswered
      ? `Europe PMC's record of doi ${doi} couldn't be read in time, so that paper's retraction and correction status wasn't checked.`
      : undefined;
  return joinNotes(named, unchecked);
}
