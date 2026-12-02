/** Dates as the databases report them, and as their APIs take them: bounds for a filter, keys for sorting. */

/**
 * A date bound as YYYY-MM-DD, for APIs that accept nothing else (ChinaRxiv answers 422):
 * "2020" → 2020-01-01 as a lower bound or 2020-12-31 as an upper one, "2020-05" →
 * 2020-05-01 or 2020-05-31. Undefined for anything that isn't a date.
 */
export function isoDateBound(value: string | undefined, bound: "from" | "to"): string | undefined {
  const m = /^(\d{4})(?:[-/](\d{1,2})(?:[-/](\d{1,2}))?)?$/.exec(value?.trim() ?? "");
  if (!m) return undefined;
  const year = Number(m[1]);
  const month = m[2] ? Number(m[2]) : bound === "from" ? 1 : 12;
  if (month < 1 || month > 12) return undefined;
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const day = m[3] ? Number(m[3]) : bound === "from" ? 1 : lastDay;
  if (day < 1 || day > lastDay) return undefined;
  return `${m[1]}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/** A date key counts a year in steps of this, a month in steps of {@link MONTH_STEP}, and a day by one: 20260624. */
const YEAR_STEP = 10_000;
const MONTH_STEP = 100;

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/**
 * A publication date as a number that sorts chronologically (YYYYMMDD, 0 for a missing month
 * or day), from the forms the databases report: "2019 Nov-Dec" (the first month counts),
 * "2021 Mar 15", "2021 Spring" (year only), "2024-12-16". Undefined without a year.
 */
export function dateKey(date: string | undefined): number | undefined {
  const m = /^\s*(\d{4})(?:[-/ ]+(\d{1,2}|[a-z]{3})[a-z]*\.?(?:[-/ ]+(\d{1,2})\b)?)?/i.exec(date ?? "");
  if (!m) return undefined;
  const month = !m[2] ? 0 : /^\d+$/.test(m[2]) ? Number(m[2]) : MONTHS.indexOf(m[2].toLowerCase()) + 1;
  if (month < 1 || month > 12) return Number(m[1]) * YEAR_STEP;
  const day = m[3] && Number(m[3]) <= 31 ? Number(m[3]) : 0;
  return Number(m[1]) * YEAR_STEP + month * MONTH_STEP + day;
}

/**
 * When a record was first published, as a {@link dateKey}; -1 without a date. That is the earlier
 * of its issue and electronic publication dates, as PubMed's website sorts by publication date
 * ("Citations with more than one publication date, such as electronic and print, are sorted by their
 * earliest publication date", PubMed Help, checked 2026-10-22) and both PubMed's and Europe PMC's date
 * filters match, unless
 * one date only narrows the other: PMID 42422741, issue "2026" and online "2026 Jun 24", was first
 * published on June 24, as NCBI's own sort date for it says, not at the start of 2026 (2026-10-22).
 */
export function firstPublished(article: { pubDate?: string; epubDate?: string }): number {
  const issue = dateKey(article.pubDate);
  const online = dateKey(article.epubDate);
  if (issue === undefined || online === undefined) return issue ?? online ?? -1;
  if (narrows(online, issue)) return online;
  if (narrows(issue, online)) return issue;
  return Math.min(issue, online);
}

/** Whether a date key falls within the year or month another leaves open: 20260624 within 20260000 or 20260600. */
function narrows(precise: number, vague: number): boolean {
  const span = vague % YEAR_STEP === 0 ? YEAR_STEP : vague % MONTH_STEP === 0 ? MONTH_STEP : 0;
  return precise > vague && precise < vague + span;
}
