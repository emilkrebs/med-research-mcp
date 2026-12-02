/** esummary's JSON as articles: the metadata of a PubMed record, without its abstract. */

import { correctionLink, LINK_TYPES } from "../adapters/corrections.js";
import { isPmcid, isPmid } from "../ids.js";
import { toArray } from "../json-fields.js";
import { parseJson } from "../request.js";
import type { Article, Correction } from "../types.js";

interface EsummaryDoc {
  uid?: string;
  title?: string;
  fulljournalname?: string;
  source?: string;
  pubdate?: string;
  /** "2018 Sep 20", or "" when there is none. */
  epubdate?: string;
  sortpubdate?: string;
  authors?: { name?: string }[];
  articleids?: { idtype?: string; value?: string }[];
  pubtype?: string[];
  /** The record's CommentsCorrections links (see LINK_TYPES in ../adapters/corrections.ts). */
  references?: { reftype?: string; pmid?: number | string }[];
  /** Present on NCBI's ERROR-DOC shape for uids it doesn't recognize, e.g. a nonexistent PMID. */
  error?: string;
}

/** The correction links of an esummary record, in its order, as the efetch path gives them: `id` only for a link to a PMID. */
function esummaryCorrections(references: EsummaryDoc["references"]): Correction[] {
  const out: Correction[] = [];
  for (const ref of toArray(references)) {
    const type = LINK_TYPES.get(String(ref?.reftype ?? "").trim().toLowerCase());
    if (!type) continue;
    const id = String(ref?.pmid ?? "").trim();
    out.push(correctionLink(type, isPmid(id) ? id : undefined));
  }
  return out;
}

function docToArticle(pmid: string, doc: EsummaryDoc): Article {
  const doi = doc.articleids?.find((a) => a.idtype === "doi")?.value;
  const pmcid = doc.articleids?.find((a) => a.idtype === "pmc")?.value;
  const article: Article = {
    id: pmid,
    title: (doc.title ?? "").replace(/\.$/, ""),
    authors: toArray(doc.authors)
      .map((a) => a.name ?? "")
      .filter(Boolean),
    journal: doc.fulljournalname ?? doc.source ?? "",
    pubDate: doc.pubdate ?? "",
    publicationTypes: toArray(doc.pubtype),
  };
  if (doc.epubdate?.trim()) article.epubDate = doc.epubdate.trim();
  if (doi) article.doi = doi;
  if (pmcid && isPmcid(pmcid)) article.pmcid = pmcid.toUpperCase();
  // The links, so that a record known only from esummary shows an expression of concern, and the notice's id, as one from
  // efetch does. efetch's replace them (applyEfetch), and are the ones cached.
  const corrections = esummaryCorrections(doc.references);
  if (corrections.length > 0) article.corrections = corrections;
  return article;
}

/** The articles of an esummary response body for `pmids`; a PMID NCBI holds no record for is absent from the Map. */
export function parseEsummary(body: string, pmids: readonly string[]): Map<string, Article> {
  const out = new Map<string, Article>();
  const data = parseJson<{ result?: Record<string, EsummaryDoc | string[]> }>(body, "esummary");
  const result = data.result;
  if (!result) return out;
  for (const pmid of pmids) {
    // Only the result's own keys: an id such as "constructor" is not a record of the Object it inherits from.
    const doc = Object.hasOwn(result, pmid) ? result[pmid] : undefined;
    // NCBI returns an ERROR-DOC object (uid + error, no title) for uids it doesn't
    // recognize — e.g. a nonexistent PMID — rather than omitting the key entirely.
    // Skip it so the pmid stays absent from the returned Map and is reported missing.
    if (!doc || Array.isArray(doc) || doc.error) continue;
    out.set(pmid, docToArticle(pmid, doc));
  }
  return out;
}
