/**
 * Readers for the fields of an upstream record, which the databases leave out, give as one value or give as a list
 * as it happens: Europe PMC's `pubType` is a string for one type and an array for several, and the XML parser gives one
 * child element as an object and several as an array.
 */

/** The value as a list: none for an absent one, the array itself, or a list of the one value. */
export function toArray<T>(value: T | T[] | undefined | null): T[] {
  if (value == null) return [];
  return Array.isArray(value) ? value : [value];
}

/** First element of an array (as a trimmed string), or the value itself, or undefined. */
export function first(value: unknown): string | undefined {
  const v = Array.isArray(value) ? value[0] : value;
  if (v == null) return undefined;
  const s = String(v).trim();
  return s.length > 0 ? s : undefined;
}

/** Coerce a value (scalar or array) into a clean string array. */
export function strArray(value: unknown): string[] {
  return toArray(value)
    .map((x) => (x == null ? "" : String(x).trim()))
    .filter((s) => s.length > 0);
}
