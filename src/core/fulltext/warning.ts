/** The notes a result's warning is made of, besides what the records say of the article's standing (see standing.ts). */

import type { Article } from "../types.js";

/** The notes that exist, in order, as one text; undefined when there are none. */
export function joinNotes(...notes: (string | undefined)[]): string | undefined {
  const present = notes.filter((n): n is string => Boolean(n));
  return present.length > 0 ? present.join(" ") : undefined;
}

/**
 * What to say with ChinaRxiv's text: it is a machine translation, to check against the original. Nothing for
 * a record whose original is English; a record that couldn't be read counts as translated, as in search.
 */
export function translationNote(record: Article | undefined): string | undefined {
  if (record && !record.machineTranslated) return undefined;
  const original = record?.originalUrl ? ` at ${record.originalUrl}` : " (its originalUrl is in the record literature_fetch returns)";
  return `Machine translation into English by ChinaRxiv, a third-party service, not the authors' wording: check numbers and claims against the original${original} before relying on them.`;
}

/** What to say with the abstract of a ChinaXiv or RussiaRxiv record returned in place of its text. */
export function abstractNotes(record: Article | undefined): string[] {
  const notes = [translationNote(record)];
  if (record?.machineGeneratedAbstract) notes.push("ChinaRxiv wrote this abstract, not the authors.");
  if (record?.abstractTruncated) notes.push("The abstract is cut at 500 characters, as ChinaRxiv's search shows it: its full record couldn't be read.");
  return notes.filter((n): n is string => n !== undefined);
}
