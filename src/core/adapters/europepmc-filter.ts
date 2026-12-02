/**
 * The publication types Europe PMC is asked for and asked to leave out for a design filter (studyTypes, minDesignTier), as
 * the PubMed client does with [pt] (see designPublicationTypes and excludedPublicationTypes in ../grader.ts): the part of a
 * PubMed filter that Europe PMC's phrase search for a type can't carry over as it is.
 */

import { designPublicationTypes, excludedPublicationTypes } from "../grader.js";
import { STUDY_TYPES } from "../types.js";
import type { StudyType } from "../types.js";

/**
 * Europe PMC matches `PUB_TYPE:"x"` as a run of words (any case, punctuation splitting words) in any type string of a
 * record. A record carries more than NLM's types: PMC records and MEDLINE records not yet indexed have the publisher's
 * JATS article type too ("systematic-review", "review-article", "product-review", ...), which the classifier, comparing
 * whole NLM strings, gives no design. An exclusion of a design tag whose words one of them holds would drop such records
 * although the filter keeps them: `unknown` loses a Cochrane review typed only `["systematic-review", "Journal Article"]`
 * (PMID 42803656), and `clinical-trial` a record typed `["Clinical Trial", "systematic-review", "Journal Article"]`
 * (PMID 32895128), which classifies as a clinical trial (2026-11-28: `PUB_TYPE:"systematic-review" AND NOT
 * PUB_TYPE:"Systematic Review"` and `PUB_TYPE:"review-article" AND NOT PUB_TYPE:"Review"` find none). These are the
 * strings of that kind: the JATS article types (https://jats.nlm.nih.gov/publishing/tag-library/1.3/attribute/article-type.html,
 * checked 2026-11-28) and the other type strings sampled from Europe PMC that hold the words of a design tag but are none,
 * among them NLM's Clinical Trial Protocol, Book Review and Scientific Integrity Review. The sample is not the whole index,
 * so a string of this kind that no record of it showed could still match: the post-filter drops the records such an
 * exclusion lets through, and says so, while one it wrongly drops is lost.
 */
const OTHER_TYPES: readonly string[] = [
  // NLM publication types that are no design (not in the classifier's design tags)
  "Clinical Trial Protocol",
  "Book Review",
  "Scientific Integrity Review",
  // JATS article types and other publisher strings
  "book-review",
  "product-review",
  "review-article",
  "systematic-review",
];

/** The words of a type string or tag name: lower case, split at anything that is not a letter or a digit. */
const typeWords = (type: string): string[] => type.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

/** Whether Europe PMC's phrase search for the name `name` finds the type string `type`: its words are a run of the string's. */
function phraseFinds(name: string, type: string): boolean {
  const hay = typeWords(type);
  const needle = typeWords(name);
  return hay.some((_, i) => needle.every((word, j) => hay[i + j] === word));
}

/** The publication types Europe PMC is asked to leave out for a filter: {@link excludedPublicationTypes}, less those it can't phrase. */
export function excludedOnEuropePmc(studyTypes?: readonly StudyType[], minDesignTier?: number): string[] {
  const everyDesign = designPublicationTypes(STUDY_TYPES.filter((t) => t !== "unknown")) ?? [];
  let names = excludedPublicationTypes(studyTypes, minDesignTier).filter((name) => !OTHER_TYPES.some((type) => phraseFinds(name, type)));
  // A phrase also finds the longer design names that hold it ("Meta-Analysis" finds "Network Meta-Analysis"): when one of
  // those is not excluded, the phrase can't be either, as it would take the records of a design the filter keeps.
  for (let before = -1; before !== names.length; ) {
    before = names.length;
    names = names.filter((name) => everyDesign.every((other) => other === name || !phraseFinds(name, other) || names.includes(other)));
  }
  return names;
}

/**
 * The tag a filter asks for. "Clinical Trial" is asked for less the protocols, which are most of what it finds on a topic
 * with few trials: 7 of the 10 records of `tirzepatide apnea` for clinical-trial were protocols (2026-11-27). That loses no
 * record the filter keeps: no protocol carries the tag itself (PubMed: none of the 24,577 `"Clinical Trial Protocol"[pt:noexp]`
 * records has `"Clinical Trial"[pt:noexp]`, and all 24,574 protocols of Europe PMC are MEDLINE records), and the other trial
 * types are asked for by clauses of their own.
 */
export function includeType(type: string): string {
  return type === "Clinical Trial" ? `(PUB_TYPE:"Clinical Trial" AND NOT PUB_TYPE:"Clinical Trial Protocol")` : `PUB_TYPE:"${type}"`;
}
