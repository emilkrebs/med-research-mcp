/**
 * Ids of the records the library handles: PMIDs, PMCIDs and DOIs, as the databases write them and as a caller does.
 *
 * Two functions read a DOI, and they differ on purpose (see {@link cleanDoi} and {@link normalizeDoi}): the first reads the
 * `doi` field a database returns, whose value is a DOI or nothing, and is the one behind {@link doiKey}, the key records
 * are de-duplicated by; the second reads a DOI a caller typed or copied, which may be a link or have a sentence's punctuation
 * on it. Merging them would change which records count as one.
 */

/** The shape of a DOI: "10." and 4 to 9 digits of registrant code, a slash, and a suffix of no space. */
const DOI_SHAPE = /^10\.\d{4,9}\/\S+$/;

/** `d` if it has the shape of a DOI, else undefined. */
const asDoi = (d: string): string | undefined => (DOI_SHAPE.test(d) ? d : undefined);

/** `d` without a `doi:` prefix, and trimmed. */
const withoutDoiPrefix = (d: string): string => d.replace(/^doi:\s*/i, "").trim();

/**
 * Normalize the `doi` field of a database record to its bare form ("10.xxxx/…"), stripping `https://doi.org/`
 * and `doi:` prefixes. Case is preserved (some publisher servers are picky, and
 * doi.org itself is case-insensitive). Returns undefined for non-DOIs. Use
 * {@link doiKey} for the case-insensitive dedup key.
 *
 * This is not {@link normalizeDoi}, which reads a DOI a caller gave: that one also reads a link without its scheme or with
 * `www.`, decodes a percent-encoded link and drops a sentence's closing punctuation, which this one does not. This is the
 * reading the dedup keys of records are made with, and it is kept as it is.
 */
export function cleanDoi(doi: string | undefined): string | undefined {
  if (!doi) return undefined;
  return asDoi(withoutDoiPrefix(doi.trim().replace(/^https?:\/\/(dx\.)?doi\.org\//i, "")));
}

/** Case-insensitive DOI key for de-duplication. Returns undefined for non-DOIs. */
export function doiKey(doi: string | undefined): string | undefined {
  return cleanDoi(doi)?.toLowerCase();
}

/** A link to doi.org, with or without its scheme, and with the host's usual prefixes: `https://doi.org/`, `dx.doi.org/`. */
const DOI_LINK = /^(?:https?:\/\/)?(?:dx\.|www\.)?doi\.org\//i;

/**
 * Strip a DOI link or `doi:` prefix and validate the shape; return undefined if it isn't a DOI. A link to doi.org counts
 * with or without its scheme (`doi.org/10.…`, `dx.doi.org/…`, `www.doi.org/…`), and its path is percent-decoded, so that
 * `https://doi.org/10.1371%2Fjournal.pmed.0020124` is the DOI 10.1371/journal.pmed.0020124. A bare DOI is not decoded: a
 * `%` in it is its own, and `10.1371%2Fjournal…` has no slash to be one. Any other URL (a record's `url` or
 * `originalUrl`, which a model once passed as `doi`) is no DOI and is not altered into one: it yields undefined, and
 * `fetchFulltext` (fulltext.ts) names it when the id can't be resolved without it. A period, comma or
 * semicolon at the end is dropped: a DOI copied out of a sentence ("…journal.pmed.0020124.") carries the sentence's
 * punctuation, which makes it another DOI to doi.org ("10.1371/journal.pmed.0020124." is a 404 there, and finds no
 * record in Europe PMC's DOI search; checked 2026-11-27), so the call would end with the abstract.
 *
 * For a DOI a caller gave, and for a record's `doi` that is compared with one. {@link cleanDoi}, which keys the records of a
 * search by their DOI, reads neither a link without its scheme or with `www.` nor a percent-encoded one, and keeps a closing
 * period: the two are not interchangeable.
 */
export function normalizeDoi(doi: string | undefined): string | undefined {
  if (!doi) return undefined;
  let d = doi.trim();
  if (DOI_LINK.test(d)) {
    d = d.replace(DOI_LINK, "");
    try {
      d = decodeURIComponent(d);
    } catch {
      // A malformed escape ("%E0%A4%A") makes no DOI.
      return undefined;
    }
  }
  return asDoi(withoutDoiPrefix(d).replace(/[.,;]+$/, ""));
}

/** Whether `id` is a PMID's number: all digits. */
export const isPmid = (id: string): boolean => /^\d+$/.test(id);

/** Whether `id` is a PMCID, "PMC" and digits, in any case. */
export const isPmcid = (id: string): boolean => /^PMC\d+$/i.test(id);

/**
 * Whether the id of a record is a PMID: all digits, in PubMed or Europe PMC. Europe PMC's adapter gives bare digits
 * only to MEDLINE records and writes any other source's number as `SRC:id` (`toEpmcId`, europepmc.ts); ChinaXiv and
 * RussiaRxiv ids are `chinaxiv-…` and `ru-…`. A record without a database is PubMed's, as everywhere in the library.
 */
export function isPmidRecord(article: { id: string; database?: string }): boolean {
  const database = article.database ?? "pubmed";
  return (database === "pubmed" || database === "europepmc") && isPmid(article.id);
}

/**
 * A PMID as PubMed and Europe PMC key their records: bare digits, without a "PMID:" prefix or Europe PMC's name for
 * its PubMed source ("MED:9500320"; case-insensitive, spaces around the colon allowed) and without leading zeros
 * ("00012345"): esummary returns the record under its bare number, so a lookup by the padded one comes up empty,
 * and Europe PMC's `EXT_ID:00012345 AND SRC:MED` finds nothing (checked 2026-11-27). Any other id is returned as it
 * came, so a PMCID, a `PPR…` or `CBA:…` id, or a prefixed word that is no number, is never rewritten into an id it isn't.
 */
export function canonicalPmid(id: string): string {
  const digits = /^(?:(?:PMID|MED)\s*:\s*)?(\d+)$/i.exec(id)?.[1];
  return digits === undefined ? id : digits.replace(/^0+(?=\d)/, "");
}
