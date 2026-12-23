/**
 * efetch's XML as what it adds to an esummary record. It is parsed with fast-xml-parser. An AbstractText is
 * mixed content (text with <i>, <sup>, <sub>, <b> inside), which the parser would
 * split into child properties and lose; it is read as raw inner XML instead and
 * turned into text by xmlToText.
 */

import { XMLParser } from "fast-xml-parser";
import { correctionLink } from "../adapters/corrections.js";
import { errors } from "../errors.js";
import { toArray } from "../json-fields.js";
import { xmlToText } from "../text.js";
import { CORRECTION_TYPES } from "../types.js";
import type { Article, Correction, CorrectionType } from "../types.js";

/** What efetch adds to an esummary record. */
export interface EfetchData {
  abstract?: string;
  publicationTypes: string[];
  meshHeadings: string[];
  corrections: Correction[];
  registrations: Registrations;
}

type Registrations = NonNullable<Article["registrations"]>;

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  textNodeName: "#text",
  trimValues: true,
  // Every value stays the string PubMed wrote: read as a number, a registry's number of digits alone would lose its
  // leading zeros.
  parseTagValue: false,
  // Raw inner XML, entities undecoded: see extractAbstract.
  stopNodes: ["*.AbstractText"],
});

/** What efetch's XML holds for each PMID in it. Throws PARSE_FAILURE for XML the parser rejects. */
export function parseEfetch(xml: string): Map<string, EfetchData> {
  const out = new Map<string, EfetchData>();
  let parsed: Record<string, unknown>;
  try {
    parsed = parser.parse(xml) as Record<string, unknown>;
  } catch (err) {
    throw errors.parseFailure(err instanceof Error ? err.message : "invalid XML from efetch");
  }

  const set = parsed.PubmedArticleSet as { PubmedArticle?: unknown } | undefined;
  const articles = toArray(set?.PubmedArticle) as Record<string, any>[];
  for (const article of articles) {
    const citation = article?.MedlineCitation;
    if (!citation) continue;
    const pmid = extractPmid(citation.PMID);
    if (!pmid) continue;
    const articleNode = citation.Article ?? {};
    const abstract = extractAbstract(articleNode.Abstract);
    out.set(pmid, {
      ...(abstract !== undefined ? { abstract } : {}),
      publicationTypes: extractPubTypes(articleNode.PublicationTypeList),
      meshHeadings: extractMesh(citation.MeshHeadingList),
      corrections: extractCorrections(citation.CommentsCorrectionsList),
      registrations: extractRegistrations(articleNode.DataBankList),
    });
  }
  return out;
}

function extractPmid(node: unknown): string | undefined {
  if (node == null) return undefined;
  if (typeof node === "string" || typeof node === "number") return String(node);
  const text = (node as Record<string, unknown>)["#text"];
  return text != null ? String(text) : undefined;
}

/** Sections as "LABEL: text" lines. Each AbstractText arrives as its raw inner XML (a stop node). */
function extractAbstract(abstractNode: unknown): string | undefined {
  if (!abstractNode || typeof abstractNode !== "object") return undefined;
  const at = (abstractNode as Record<string, unknown>).AbstractText;
  if (at == null) return undefined;
  const parts = toArray(at)
    .map((node) => {
      if (typeof node === "string" || typeof node === "number") return xmlToText(String(node));
      if (!node || typeof node !== "object") return "";
      const rec = node as Record<string, unknown>;
      const label = rec["@_Label"];
      const text = xmlToText(String(rec["#text"] ?? ""));
      return label && text ? `${String(label)}: ${text}` : text;
    })
    .filter(Boolean);
  const joined = parts.join("\n").trim();
  return joined || undefined;
}

/** Text of an element that may carry attributes (`{ "#text": …, "@_UI": … }`) or be a bare value. */
function nodeText(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return String(node).trim();
  if (!node || typeof node !== "object") return "";
  return String((node as Record<string, unknown>)["#text"] ?? "").trim();
}

function extractPubTypes(ptl: unknown): string[] {
  if (!ptl || typeof ptl !== "object") return [];
  return toArray((ptl as Record<string, unknown>).PublicationType).map(nodeText).filter(Boolean);
}

/** Descriptor names from a MeshHeadingList (qualifiers dropped). */
function extractMesh(mhl: unknown): string[] {
  if (!mhl || typeof mhl !== "object") return [];
  return toArray((mhl as Record<string, unknown>).MeshHeading)
    .map((h) => (h && typeof h === "object" ? nodeText((h as Record<string, unknown>).DescriptorName) : ""))
    .filter(Boolean);
}

/**
 * The trial registries among the names a DataBankList can give, as NLM spells them: the first table of
 * https://www.nlm.nih.gov/bsd/medline_databank_source.html (read 2026-12-23). The page's second table (GENBANK, GEO,
 * Dryad and so on) is of molecular and data repositories, whose accession numbers are no registrations.
 */
const TRIAL_REGISTRIES = [
  "ANZCTR",
  "ChiCTR",
  "CRiS",
  "ClinicalTrials.gov",
  "CTRI",
  "DRKS",
  "EudraCT",
  "IRCT",
  "ISRCTN",
  "JapicCTI",
  "JMACCT",
  "JPRN",
  "NTR",
  "PACTR",
  "ReBec",
  "REPEC",
  "RPCEC",
  "SLCTR",
  "TCTR",
  "UMIN CTR",
];
/** The registries by their name in lower case. */
const REGISTRY_NAMES: ReadonlyMap<string, string> = new Map(TRIAL_REGISTRIES.map((name) => [name.toLowerCase(), name]));

/**
 * The trial registry numbers of a DataBankList, each once: `DataBank` elements with a `DataBankName` and an
 * `AccessionNumberList` of `AccessionNumber`s (PMIDs 38912654 and 40774158 have one, 35267907 doesn't, checked
 * 2026-12-23). Names are compared without case.
 */
function extractRegistrations(dbl: unknown): Registrations {
  if (!dbl || typeof dbl !== "object") return [];
  const found = new Map<string, Registrations[number]>();
  for (const node of toArray((dbl as Record<string, unknown>).DataBank)) {
    if (!node || typeof node !== "object") continue;
    const bank = node as Record<string, unknown>;
    const registry = REGISTRY_NAMES.get(nodeText(bank.DataBankName).toLowerCase());
    if (!registry) continue;
    const list = bank.AccessionNumberList as { AccessionNumber?: unknown } | undefined;
    for (const id of toArray(list?.AccessionNumber).map(nodeText).filter(Boolean)) found.set(`${registry}:${id}`, { registry, id });
  }
  return [...found.values()];
}

const CORRECTION_SET: ReadonlySet<string> = new Set(CORRECTION_TYPES);

/**
 * Retraction, expression-of-concern, erratum and update links from a
 * CommentsCorrectionsList (RefType names per NLM's MEDLINE/PubMed XML element
 * descriptions). UpdateIn and UpdateOf include a preprint's link to its journal article and
 * the article's link back (see grader.ts). Comment and citation links are dropped.
 */
function extractCorrections(ccl: unknown): Correction[] {
  if (!ccl || typeof ccl !== "object") return [];
  const out: Correction[] = [];
  for (const node of toArray((ccl as Record<string, unknown>).CommentsCorrections)) {
    if (!node || typeof node !== "object") continue;
    const rec = node as Record<string, unknown>;
    const type = String(rec["@_RefType"] ?? "");
    if (!CORRECTION_SET.has(type)) continue;
    out.push(correctionLink(type as CorrectionType, extractPmid(rec.PMID)));
  }
  return out;
}

/**
 * Copy efetch's publication types, MeSH, correction links and trial registrations onto a summary.
 * efetch is the only one read for MeSH and registrations, and its publication types and correction links are
 * at least as fresh as a cached summary's or esummary's (see LINK_TYPES in ../adapters/corrections.ts), so
 * they replace older ones (a later RetractionIn must not be hidden behind an earlier ErratumIn).
 */
export function applyEfetch(article: Article, data: EfetchData): void {
  if (data.publicationTypes.length > 0) article.publicationTypes = data.publicationTypes;
  if (data.meshHeadings.length > 0) article.meshHeadings = data.meshHeadings;
  else delete article.meshHeadings;
  if (data.corrections.length > 0) article.corrections = data.corrections;
  else delete article.corrections;
  if (data.registrations.length > 0) article.registrations = data.registrations;
  else delete article.registrations;
}
