/** Language codes: the ISO 639-2 codes the databases return, and the ISO 639-1 codes a search is given. */

const ISO_639_2_TO_1: Record<string, string> = {
  eng: "en",
  spa: "es",
  por: "pt",
  rus: "ru",
  zho: "zh",
  chi: "zh",
  jpn: "ja",
  fre: "fr",
  fra: "fr",
  ger: "de",
  deu: "de",
  ita: "it",
  kor: "ko",
};

/** Map a 3-letter ISO 639-2 code to 2-letter 639-1 when possible; pass 2-letter through. */
export function toIso1(lang: string | undefined): string | undefined {
  if (!lang) return undefined;
  const l = lang.trim().toLowerCase();
  if (l.length === 2) return l;
  return ISO_639_2_TO_1[l] ?? l;
}

/**
 * The two-letter codes of ISO 639-1 that the Library of Congress, the registration authority for ISO 639-2, lists beside
 * the three-letter ones in its table (https://www.loc.gov/standards/iso639-2/ISO-639-2_utf-8.txt, read 2026-11-28): 183.
 * `bh` (Bihari languages, a collective code) is not among them: the table gives `bih` no two-letter code.
 */
const ISO_639_1 = new Set(
  [
    "aa ab ae af ak am an ar as av ay az ba be bg bi bm bn bo br bs ca ce ch co cr cs cu cv cy da de dv dz ee el en",
    "eo es et eu fa ff fi fj fo fr fy ga gd gl gn gu gv ha he hi ho hr ht hu hy hz ia id ie ig ii ik io is it iu ja",
    "jv ka kg ki kj kk kl km kn ko kr ks ku kv kw ky la lb lg li ln lo lt lu lv mg mh mi mk ml mn mr ms mt my na nb",
    "nd ne ng nl nn no nr nv ny oc oj om or os pa pi pl ps pt qu rm rn ro ru rw sa sc sd se sg si sk sl sm sn so sq",
    "sr ss st su sv sw ta te tg th ti tk tl tn to tr ts tt tw ty ug uk ur uz ve vi vo wa wo xh yi yo za zh zu",
  ]
    .join(" ")
    .split(" "),
);

/**
 * The `language` of a search as the adapters read it: trimmed and in lower case ("RU" is "ru"), or undefined for none
 * (an empty or blank one, which a client may send for "no preference", as a blank dateRange bound is none). A BCP 47
 * style tag is read by its primary subtag: "en-US" is "en", "zh-Hans-CN" is "zh". Only the shape is read there (two or
 * three letters, then subtags of up to eight letters or digits, joined by hyphens): anything else is returned as it is.
 * It is not checked: {@link isIso639_1} does that, so "eng-US" and "xx-US" come back as "eng" and "xx", and are refused.
 */
export function normalizeLanguage(language: string | undefined): string | undefined {
  const tag = language?.trim().toLowerCase();
  if (!tag) return undefined;
  return /^[a-z]{2,3}(?:-[a-z0-9]{1,8})+$/.test(tag) ? tag.slice(0, tag.indexOf("-")) : tag;
}

/** Whether `code` is a two-letter ISO 639-1 code (see {@link ISO_639_1}), in lower case. */
export function isIso639_1(code: string): boolean {
  return ISO_639_1.has(code);
}
