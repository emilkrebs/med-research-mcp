/** What an id passed to `fetchFulltext` stands for: a PMID, a Europe PMC id, a ChinaRxiv id, or none of them. */

import { isPmid } from "../ids.js";
import type { RecordDatabase } from "./deps.js";

/** Ids Europe PMC's full-text API takes as they are: PMCIDs, and preprint ids (for preprints it has the text of). */
const EUROPE_PMC_ID = /^(?:PMC|PPR)\d+$/i;
/**
 * The ids of Europe PMC's other sources, as its search returns them (checked 2026-11-16, each found again by its exact
 * id query): "SRC:digits" for the numeric ids of a source other than MED, which would collide with PMIDs (CBA:644335 of
 * Chinese Biological Abstracts, ETH:836421), and letters then digits for the rest (IND609546324 of AGR, US2012071552
 * and WO2012049332 of PAT, C2201 of CTX, NBK625970). A bare number is a PMID.
 */
const EUROPE_PMC_OTHER_ID = /^(?:[A-Za-z]{3}:\d+|[A-Za-z]{1,5}\d[A-Za-z0-9]*)$/;
/** ChinaRxiv's ids, as its API issues them (2026-11-16): ChinaXiv's `chinaxiv-YYYYMM.NNNNN`, RussiaRxiv's `ru-YYYYMM.NNNNN`. */
const CHINARXIV_ID = /^(chinaxiv|ru)-\d{6}\.\d+$/i;

/** `id` as Europe PMC's full-text API takes it (upper case) if it is a PMCID or a preprint id, else undefined. */
export const asEuropePmcId = (id: string): string | undefined => (EUROPE_PMC_ID.test(id) ? id.toUpperCase() : undefined);

/** The kinds of id `fetchFulltext` reads. At most one of `europePmcId`, `chinarxivId` and `otherId` is set, and none for a PMID. */
export interface ArticleId {
  /** The id as the caller gave it, a PMID as its digits. */
  id: string;
  /** A PMCID or preprint id, upper case. */
  europePmcId: string | undefined;
  /** A ChinaXiv or RussiaRxiv id, lower case as the API issues it. */
  chinarxivId: string | undefined;
  /** The corpus of a ChinaRxiv id: its prefix. */
  chinarxivCorpus: RecordDatabase | undefined;
  /**
   * An id of Europe PMC's other sources (CBA:…, IND…): looked up there like a preprint's. The checks of the other kinds
   * come first, so that neither a ChinaRxiv id (it has a hyphen) nor a bare number (a PMID) can reach it.
   */
  otherId: string | undefined;
  /**
   * The key records of this id are kept under: the id as Europe PMC and ChinaRxiv write it. An id of none of those shapes,
   * which arrives with a DOI, names no record: the DOI is all there is to go by, and no cache is read under the id.
   */
  recordId: string | undefined;
  /** Whether the id has a record of its own to check a DOI against: a PMID, a PMCID or preprint id, another id of Europe PMC's. (ChinaRxiv's records carry no DOI.) */
  checkable: boolean;
  /** Whether the id is enough to proceed without a DOI; any other id can arrive with one, and DOI-based resolution is database-agnostic. */
  resolvesAlone: boolean;
}

/** Classifies an id, as a PMID is its digits (see `canonicalPmid`). */
export function classifyId(id: string): ArticleId {
  const europePmcId = asEuropePmcId(id);
  // ChinaXiv and RussiaRxiv ids are lowercase, as the API issues them; the corpus is the id's prefix.
  const chinarxivMatch = CHINARXIV_ID.exec(id);
  const chinarxivId = chinarxivMatch ? id.toLowerCase() : undefined;
  const chinarxivCorpus: RecordDatabase | undefined = chinarxivMatch ? (chinarxivMatch[1]!.toLowerCase() === "ru" ? "russiarxiv" : "chinaxiv") : undefined;
  const otherId = !isPmid(id) && !europePmcId && !chinarxivId && EUROPE_PMC_OTHER_ID.test(id) ? id.toUpperCase() : undefined;
  const recordId = chinarxivId ?? europePmcId ?? otherId ?? (isPmid(id) ? id : undefined);
  return {
    id,
    europePmcId,
    chinarxivId,
    chinarxivCorpus,
    otherId,
    recordId,
    checkable: recordId !== undefined && !chinarxivId,
    resolvesAlone: recordId !== undefined,
  };
}
