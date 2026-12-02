/** The fallback: the result of a call that found no full text, and the warning that says why. */

import type { FulltextOutput } from "../types.js";
import type { UnpaywallLookup } from "../unpaywall.js";
import { part } from "./paging.js";
import type { Miss, Source } from "./sources.js";
import { joinNotes } from "./warning.js";

/** What `noneResult` is made of. */
interface NoneResultInput {
  id: string;
  doi: string | undefined;
  abstract: string | undefined;
  offset: number;
  maxChars: number;
  /** Why there is no text; empty for none. */
  reason: string;
  /** The article's standing, said first; see `standingWarning`. */
  standing: string | undefined;
}

/**
 * The fallback: the abstract, and why there is no full text, after the article's `standing` when its records
 * give one. A caller reading on from an offset gets no text, since it would take the abstract for the next
 * part of the full text it was reading.
 *
 * The abstract is cut to `maxChars` as a text's first part is (see {@link part}: at a break near the end, `truncated` and
 * `totalChars`, here the abstract's length), but is never paged: a later call with an offset gets no text, so there is no
 * `nextOffset` to read on from, and the warning sends the caller to literature_fetch, which returns the abstract whole.
 */
export function noneResult({ id, doi, abstract, offset, maxChars, reason, standing }: NoneResultInput): FulltextOutput {
  const shown = abstract && offset === 0 ? part(abstract, 0, maxChars) : undefined;
  const returned =
    offset > 0
      ? `No full text found, so there is no part from offset ${offset}; call without offset for the abstract.`
      : shown?.truncated
        ? `No full text found; returned the abstract only, cut to its first ${shown.fulltext!.length} of ${shown.totalChars} characters to fit maxChars: literature_fetch returns it whole.`
        : abstract
          ? "No full text found; returned the abstract only."
          : "No full text found, and no abstract is available.";
  return {
    id,
    ...(doi ? { doi } : {}),
    source: "none",
    ...(shown ? { fulltext: shown.fulltext, totalChars: shown.totalChars } : {}),
    format: "markdown",
    truncated: shown?.truncated ?? false,
    warning: joinNotes(standing, reason ? `${returned} ${reason}` : returned)!,
  };
}


/** What a location's answer means, completing "<location> …". */
function describeMiss(miss: Miss): string {
  switch (miss.kind) {
    case "status":
      if (miss.status === 401 || miss.status === 402 || miss.status === 403) {
        return `refused access (HTTP ${miss.status}): the article is paywalled, or the site blocks automated clients`;
      }
      if (miss.status === 404 || miss.status === 410) return `has no such page (HTTP ${miss.status})`;
      if (miss.status === 429) return "rate-limited the request (HTTP 429)";
      return `answered HTTP ${miss.status}`;
    case "abstract-only":
      return "showed little beyond the abstract: a paywalled landing page, or a very short article";
    case "no-text":
      return "had no article text to extract";
    case "unreachable":
      return "couldn't be reached";
    case "refused":
      return "was refused for its network address";
  }
}

/** Paywalled, or a landing page: what an institutional proxy can get past. */
const looksPaywalled = (miss: Miss): boolean =>
  miss.kind === "abstract-only" || (miss.kind === "status" && [401, 402, 403].includes(miss.status ?? 0));

/** The fallback's reason: what each source answered, and what the user can do about it. */
export function fallbackWarning(ctx: {
  doi: string | undefined;
  pmcid: string | undefined;
  /** Whether the id's record was read. Where there was no DOI to try, that says whether the record has none or couldn't be had. */
  recordRead: boolean;
  /** The record's url, which a browser may open when there was no DOI to try; undefined when it has none. */
  url: string | undefined;
  /** What Unpaywall answered; undefined when there was no DOI to ask about. */
  unpaywall: UnpaywallLookup | undefined;
  /** Whether Unpaywall requests carry the project's shared contact address. */
  unpaywallSharedContact: boolean;
  proxyConfigured: boolean;
  misses: Miss[];
  /** What to say about the abstract being returned (a machine translation, a cut preview), at the end. */
  abstractNotes: string[];
}): string {
  const parts: string[] = [];
  const of = (source: Source): Miss[] => ctx.misses.filter((m) => m.source === source);

  const chinarxiv = of("chinarxiv")[0];
  if (chinarxiv) parts.push(chinarxiv.kind === "no-text" ? "ChinaRxiv has no text for this record." : `ChinaRxiv ${describeMiss(chinarxiv)}.`);

  const europePmc = of("europepmc")[0];
  if (europePmc && ctx.pmcid) {
    parts.push(
      europePmc.kind === "status" && europePmc.status !== 429
        ? `Europe PMC has no open-access full text for ${ctx.pmcid}.`
        : `Europe PMC's full text for ${ctx.pmcid} ${describeMiss(europePmc)}.`,
    );
  }
  const unpaywall = ctx.unpaywall;
  if (unpaywall?.status === "off") {
    parts.push("Open-access copies weren't looked up: Unpaywall is turned off (MED_RESEARCH_UNPAYWALL=0) or has no contact email.");
  } else if (unpaywall?.status === "failed") {
    const status = unpaywall.httpStatus;
    const answer = status === undefined ? "couldn't be reached" : status === 429 ? "rate-limited the lookup (HTTP 429)" : `answered HTTP ${status}`;
    parts.push(`Unpaywall ${answer}, so open-access copies weren't looked up.`);
    // A client error may be about the address, which every installation without its own shares.
    if (ctx.unpaywallSharedContact && status !== undefined && status >= 400 && status < 500) {
      parts.push("The lookup carried the project's shared contact address: set your own in NCBI_EMAIL or MED_RESEARCH_UNPAYWALL_EMAIL.");
    }
  } else if (!ctx.doi) {
    // No DOI, so the routes that go by one never ran: say so, as the other locations are said to have answered. "No DOI" is
    // said only of a record that was read; one that couldn't be read gave no DOI to go by, and may have one.
    const skipped = ctx.proxyConfigured ? "Unpaywall, the proxy and the publisher's site" : "Unpaywall and the publisher's site";
    parts.push(
      ctx.recordRead
        ? `The record has no DOI, so ${skipped} were not tried.${ctx.url ? ` A browser may open ${ctx.url}.` : ""}`
        : `The record couldn't be read, so no DOI was known and ${skipped} were not tried.`,
    );
  } else if (unpaywall) {
    const reasons = [...new Set(of("unpaywall").map(describeMiss))];
    if (reasons.length > 0) {
      parts.push(`None of Unpaywall's open-access copies yielded the text (${reasons.join("; ")}).`);
    } else {
      // "found" with nothing tried: its only copies were PMC's or Europe PMC's, already tried by PMCID or not fetchable.
      parts.push(unpaywall.status === "found" && ctx.pmcid ? "Unpaywall lists no other open-access copy." : "Unpaywall found no open-access copy.");
    }
  }
  const proxy = of("proxy")[0];
  if (proxy) parts.push(`The proxy ${describeMiss(proxy)}; it works only if it lets this machine in without a login.`);
  const direct = of("direct")[0];
  if (direct) {
    if (direct.kind === "status" && direct.host === "doi.org" && (direct.status === 404 || direct.status === 410)) {
      parts.push(`doi.org has no record of DOI ${ctx.doi}: check it.`);
    } else {
      const site = direct.kind === "status" && direct.host && direct.host !== "doi.org" ? `The publisher's site (${direct.host})` : `The publisher's site`;
      parts.push(`${site} ${describeMiss(direct)}.`);
      if (!ctx.proxyConfigured && looksPaywalled(direct)) {
        parts.push("If your institution licenses the journal, MED_RESEARCH_PROXY_PREFIX can reach it through the institution's proxy.");
      }
      parts.push(`A browser may still open https://doi.org/${ctx.doi}.`);
    }
  }
  if (ctx.misses.some((m) => m.kind === "refused")) {
    parts.push(
      "Some locations were refused because their host names resolve to private or reserved network addresses, " +
        "as they do behind a fake-IP DNS proxy (Clash, Surge or sing-box in TUN mode). On a personal machine, set " +
        "MED_RESEARCH_FULLTEXT_ALLOW_PRIVATE=1 to allow them; never on a shared server.",
    );
  }
  parts.push(...ctx.abstractNotes);
  return parts.join(" ");
}
