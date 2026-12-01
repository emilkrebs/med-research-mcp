/** The URLs each route of `fetchFulltext` fetches a text from, and the lookup that gives Unpaywall's. */

import type { UnpaywallClient, UnpaywallLookup } from "../unpaywall.js";

/** Europe PMC's REST API; `<PMCID>/fullTextXML` returns an open-access article as JATS XML. */
const EUROPE_PMC_FULLTEXT = "https://www.ebi.ac.uk/europepmc/webservices/rest/";

/** Europe PMC's full-text API for a PMCID or preprint id (upper case). */
export const europePmcFullTextUrl = (pmcid: string): string => `${EUROPE_PMC_FULLTEXT}${pmcid}/fullTextXML`;

/** Whether `url` is a request to Europe PMC's full-text API, whose answer is JATS XML. */
export const isEuropePmcFullTextUrl = (url: string): boolean => url.startsWith(EUROPE_PMC_FULLTEXT);

/** The publisher's page that doi.org redirects a DOI to. */
export const doiUrl = (doi: string): string => `https://doi.org/${doi}`;

/** The DOI behind an institutional proxy's prefix. */
export function proxyUrl(prefix: string, doi: string): string {
  return `${prefix.replace(/\/+$/, "")}/${doi}`;
}

/**
 * Unpaywall's open-access URLs, in its order, with PMC and Europe PMC pages
 * replaced. Both allow automated downloading of articles only through their
 * APIs and bulk services: "Do not use any other automated processes for
 * downloading articles, even if you are only retrieving articles from the PMC
 * Article Datasets" (https://pmc.ncbi.nlm.nih.gov/about/copyright/, checked
 * 2026-10-19), and Europe PMC names its OAI, RESTful, SOAP and bulk services
 * as the only ones for automated downloading (https://europepmc.org/Copyright).
 * So a PMC or Europe PMC page becomes a request to Europe PMC's full-text API
 * for its PMCID, or is dropped when it has none.
 */
export function openAccessUrls(urls: string[]): string[] {
  const out: string[] = [];
  for (const url of urls) {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      continue;
    }
    const host = parsed.hostname.toLowerCase();
    let target: string | null = url;
    if (host === "pmc.ncbi.nlm.nih.gov" || (/(^|\.)ncbi\.nlm\.nih\.gov$/.test(host) && /^\/pmc\//i.test(parsed.pathname))) {
      // Unpaywall's usual form is ".../pmc/articles/4974751", without the PMC prefix.
      const number = /\/articles\/(?:PMC)?(\d+)/i.exec(parsed.pathname)?.[1] ?? /PMC(\d+)/i.exec(parsed.search)?.[1];
      target = number ? europePmcFullTextUrl(`PMC${number}`) : null;
    } else if (/(^|\.)europepmc\.org$/.test(host)) {
      // PMC articles and preprints (PPR…) have full text in the API; abstract pages don't.
      const id = /\b(PMC\d+|PPR\d+)\b/i.exec(parsed.pathname + parsed.search)?.[1];
      target = id ? europePmcFullTextUrl(id.toUpperCase()) : null;
    }
    if (target && !out.includes(target)) out.push(target);
  }
  return out;
}

/** The client's answer; an injected client that throws counts as a failed lookup. */
export async function safeLookup(client: UnpaywallClient, doi: string): Promise<UnpaywallLookup> {
  try {
    return await client.lookup(doi);
  } catch {
    return { status: "failed" };
  }
}
