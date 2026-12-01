/**
 * The correction links of a record (retraction, expression of concern, erratum, update), as the databases that list
 * them in a record's CommentsCorrections give them: the names they use, and the link as a record carries it.
 */

import type { Correction, CorrectionType } from "../types.js";

/**
 * The link types (lower case) that become a {@link CorrectionType}, as the RefType names efetch gives them (see
 * extractCorrections in ../ncbi/efetch.ts). esummary names them in `reftype` and Europe PMC in `type`, so both read them here.
 * Checked live 2026-11-16: esummary of PMID 33247380 has `references: [{refsource: "Biol Trace Elem Res.
 * 2025 Jan;203(1):589. doi: 10.1007/s12011-024-04150-3.", reftype: "Retraction in", pmid: 38512453, note: ""}]` next to
 * its "Retracted Publication" type; that of PMID 27578231 has no such type and `reftype: "Expression of concern in"`
 * with `pmid: 42781840`. In esummary of up to 300 records each of PubMed's `hasretractionin`, `haserratumin`,
 * `hasupdatein`, `hasupdateof` and `hasexpressionofconcernin` (100 each from three places of the pub_date order), the
 * five names below came as "Retraction in", "Erratum in", "Update in", "Update of" and "Expression of concern in",
 * and `pmid` was a number, or "" for a link to a record PubMed doesn't hold (3 of 334 "Erratum in" links, 37 of 344
 * "Retraction in", 17 of 318 "Update of", none of 303 "Update in" and 205 "Expression of concern in"). The other
 * links seen ("Comment in", "Comment on", "Erratum for", "Retraction of", "Republished in" and "from", "Original
 * report in", "Summary for patients in", "Dataset described in", "Dataset use reported in") are not kept, as in efetch.
 */
export const LINK_TYPES: ReadonlyMap<string, CorrectionType> = new Map<string, CorrectionType>([
  ["retraction in", "RetractionIn"],
  ["expression of concern in", "ExpressionOfConcernIn"],
  ["erratum in", "ErratumIn"],
  ["update in", "UpdateIn"],
  ["update of", "UpdateOf"],
]);

/** The link to the notice with `id`, or a link without an id when the database names none. */
export function correctionLink(type: CorrectionType, id: string | undefined): Correction {
  return { type, ...(id ? { id } : {}) };
}
