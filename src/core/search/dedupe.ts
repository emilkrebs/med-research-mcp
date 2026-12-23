/**
 * De-duplication of the records the databases of one search return: which records are copies of one paper, and
 * what the merged record keeps of the others.
 */

import { notEvidence, rankKey } from "../grader.js";
import { doiKey, isPmidRecord } from "../ids.js";
import { RECORD_FLAGS } from "../types.js";
import type { Correction, GradedArticle, RecordFlag } from "../types.js";

/**
 * The keys under which a record is merged with its other copies: its DOI and, when its id is a PMID, that PMID
 * (PubMed and Europe PMC's MEDLINE records of one paper share it, DOI or not, and one copy may lack the DOI the other
 * has). Any other id counts only for the same database, and only without a DOI, so a DOI-less record that a database
 * returned twice (the chinaxiv adapter with language "ru" and the russiarxiv adapter search the same corpus) is one.
 */
function mergeKeys(article: GradedArticle): string[] {
  const doi = doiKey(article.doi);
  const pmid = isPmidRecord(article);
  const keys: string[] = [];
  if (doi) keys.push(`doi:${doi}`);
  if (pmid) keys.push(`pmid:${article.id}`);
  if (!doi && !pmid) keys.push(`id:${article.database ?? "pubmed"}:${article.id}`);
  return keys;
}

/**
 * Keep one article per paper: copies that share a DOI or a PMID are one, also through a third copy that has both (see
 * {@link mergeKeys}, and {@link mergeDuplicate}: the flags and links of the other copies are kept with the one that
 * is). The merged copy takes the place of the first. A preprint and its journal article have different DOIs and PMIDs
 * and stay two records, linked by their `corrections`. Records of different databases whose ids are not PMIDs are
 * never merged without a DOI.
 */
export function dedupeRecords(articles: GradedArticle[]): GradedArticle[] {
  // Union-find over positions, the lower one the root, so that a group sits where its first copy was.
  const root = articles.map((_, i) => i);
  const find = (i: number): number => (root[i] === i ? i : (root[i] = find(root[i]!)));
  const owner = new Map<string, number>();
  articles.forEach((article, i) => {
    for (const key of mergeKeys(article)) {
      const seen = owner.get(key);
      if (seen === undefined) owner.set(key, i);
      else root[Math.max(find(seen), find(i))] = Math.min(find(seen), find(i));
    }
  });
  // Map iteration keeps first-seen order: a group's first copy is its root, so the group takes its place.
  const byRoot = new Map<number, GradedArticle>();
  articles.forEach((article, i) => {
    const existing = byRoot.get(find(i));
    byRoot.set(find(i), existing ? mergeDuplicate(existing, article) : article);
  });
  return [...byRoot.values()];
}

/**
 * Flags about the paper rather than one database's record of it: a retraction indexed in one database
 * applies to every copy of the paper.
 */
const PAPER_FLAGS: ReadonlySet<RecordFlag> = new Set(["retracted", "expression-of-concern", "corrected", "updated"]);

/**
 * The links of two records of the same paper together: the first's, then the second's that it lacks. A link
 * without an id adds nothing to a record that has one of its type, as the id-less link is the same notice
 * seen from a database that doesn't hold the record. Undefined when there are none.
 */
function mergeCorrections(kept: Correction[] | undefined, other: Correction[] | undefined): Correction[] | undefined {
  if (!other?.length) return kept;
  const seen = new Set((kept ?? []).map((c) => `${c.type}:${c.id ?? ""}`));
  const held = new Set((kept ?? []).map((c) => c.type));
  const added = other.filter((c) => {
    const key = `${c.type}:${c.id ?? ""}`;
    if (seen.has(key) || (!c.id && held.has(c.type))) return false;
    seen.add(key);
    return true;
  });
  return added.length > 0 ? [...(kept ?? []), ...added] : kept;
}

/**
 * Merge two records of the same paper (same DOI or PMID): keep the higher-ranked one (the first on a tie) and
 * add the other's paper-level flags and the links (`corrections`) it has that the kept one lacks, so a
 * retraction, or the published version of a preprint, known to only one database is not lost. Copies merged on
 * a PMID may differ in what they hold, so the kept one also takes the other's `doi`, `pmcid` and `registrations` when it
 * has none of its own (`literature_fulltext` and citations need the ids, and only PubMed's copy has the registrations); a
 * value it has is never replaced, and no other field is copied.
 */
export function mergeDuplicate(first: GradedArticle, second: GradedArticle): GradedArticle {
  const [kept, other] = rankKey(second) > rankKey(first) ? [second, first] : [first, second];
  const flags = RECORD_FLAGS.filter((f) => kept.flags?.includes(f) || (PAPER_FLAGS.has(f) && other.flags?.includes(f)));
  const corrections = mergeCorrections(kept.corrections, other.corrections);
  const moreFlags = flags.length > (kept.flags?.length ?? 0);
  const moreLinks = corrections !== kept.corrections;
  const filled = {
    ...(!kept.doi && other.doi ? { doi: other.doi } : {}),
    ...(!kept.pmcid && other.pmcid ? { pmcid: other.pmcid } : {}),
    ...(!kept.registrations && other.registrations ? { registrations: other.registrations } : {}),
  };
  if (!moreFlags && !moreLinks && Object.keys(filled).length === 0) return kept;
  return {
    ...kept,
    ...filled,
    ...(moreFlags ? { flags, ...(notEvidence(flags) ? { designTier: 0 } : {}) } : {}),
    ...(moreLinks ? { corrections } : {}),
  };
}
