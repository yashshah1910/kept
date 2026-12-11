/**
 * Grounding for the investigator. Claude never writes a number. Every figure a
 * tool returns is registered here as a fact with an id (f1, f2, …) and its
 * source; Claude's notice refers to facts as {{f12}}, and code renders them.
 * The verifier rejects a notice that contains any digit outside a fact reference.
 */

export interface FactSource {
  kind: "coingecko" | "kept_store" | "computed";
  /** CoinGecko request URL (key redacted), when the figure came from one. */
  url?: string;
  fetched_at?: string;
  sha256?: string;
  raw_path?: string;
  fetch_id?: number;
  /** For a computed figure (a median, a count): the stored responses it was computed from. */
  fetch_ids?: number[];
  note?: string;
}

export interface Fact {
  id: string;
  label: string;
  value: number | string;
  display: string;
  source: FactSource;
}

export class FactRegistry {
  private facts = new Map<string, Fact>();
  private n = 0;

  add(label: string, value: number | string, display: string, source: FactSource): string {
    const id = `f${++this.n}`;
    this.facts.set(id, { id, label, value, display, source });
    return id;
  }

  /** Register and return a compact object for the tool result: { ref, value: display }. */
  ref(label: string, value: number | string | null | undefined, display: string, source: FactSource): { ref: string; shows: string } | null {
    if (value === null || value === undefined || (typeof value === "number" && !Number.isFinite(value))) return null;
    return { ref: this.add(label, value, display, source), shows: display };
  }

  get(id: string): Fact | undefined {
    return this.facts.get(id);
  }

  all(): Fact[] {
    return [...this.facts.values()];
  }
}

const REF = /\{\{\s*(f\d+)\s*\}\}/g;

/**
 * Plain-text phrases with digits that name a measurement convention rather than a
 * measured value: the ±2% depth band, 24h volume, 1h moves, the 5-minute sample.
 */
const ALLOWED_LITERALS = [/±\s?2\s?%/g, /\b2\s?%\s+depth/gi, /\b24\s?h\b/gi, /\b1\s?h\b/gi, /\b5-minute\b/gi, /[+-]2%\s+(?:depth|side|band)/gi];

/** Quantities in words would slip past the digit check ("three times", "half"). "one" is allowed: it is mostly a pronoun. */
const NUMBER_WORDS =
  /\b(zero|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundreds?|thousands?|millions?|billions?|dozens?|half|halves|halved|halving|quarters?|thirds?|fourths?|fifths?|sixths?|sevenths?|eighths?|ninths?|tenths?|twice|thrice|double[ds]?|doubling|triple[ds]?|tripling|quadrupled?|tenfold|hundredfold|percent)\b/gi;

export interface VerifyResult {
  ok: boolean;
  errors: string[];
  refs: string[];
}

export function verifyNotice(text: string, reg: FactRegistry): VerifyResult {
  const errors: string[] = [];
  const refs: string[] = [];
  for (const m of text.matchAll(REF)) {
    if (!reg.get(m[1])) errors.push(`unknown fact reference {{${m[1]}}}`);
    else refs.push(m[1]);
  }
  let rest = text.replace(REF, " ");
  for (const re of ALLOWED_LITERALS) rest = rest.replace(re, " ");
  // \p{Nd} catches every script's digits (e.g. full-width or Arabic-Indic), not only ASCII 0-9.
  const stray = [...rest.matchAll(/[^\s]*\p{Nd}[^\s]*/gu)].map((m) => m[0]);
  if (stray.length) errors.push(`digits outside fact references: ${[...new Set(stray)].slice(0, 8).map((s) => JSON.stringify(s)).join(", ")}. Use {{fN}} for every figure, date and time.`);
  const words = [...rest.matchAll(NUMBER_WORDS)].map((m) => m[0].toLowerCase());
  if (words.length) errors.push(`quantities written as words: ${[...new Set(words)].slice(0, 8).map((s) => JSON.stringify(s)).join(", ")}. Cite a fact instead.`);
  if (/\{\{(?!\s*f\d+\s*\}\})/.test(text)) errors.push("malformed reference: use exactly {{fN}}");
  return { ok: errors.length === 0, errors, refs: [...new Set(refs)] };
}

/** Replace {{fN}} with the fact's display text. `wrap` lets the caller add links or markup. */
export function renderNotice(text: string, reg: FactRegistry, wrap: (f: Fact) => string = (f) => f.display): string {
  return text.replace(REF, (_, id) => {
    const f = reg.get(id);
    return f ? wrap(f) : `{{${id}}}`;
  });
}

// ---- formatting helpers shared by the tools --------------------------------

export const fmt = {
  pct: (x: number) => `${x.toFixed(Math.abs(x) < 10 ? 2 : 1)}%`,
  signedPct: (x: number) => `${x >= 0 ? "+" : ""}${x.toFixed(2)}%`,
  usd: (x: number) => (Math.abs(x) >= 1 ? `$${Math.round(x).toLocaleString("en-US")}` : `$${x.toFixed(2)}`),
  usdPrice: (x: number) => `$${x < 1 ? x.toPrecision(4) : x.toFixed(2)}`,
  int: (x: number) => Math.round(x).toLocaleString("en-US"),
  minutes: (x: number) => (x >= 120 ? `${(x / 60).toFixed(1)} hours` : `${Math.round(x)} minutes`),
  time: (iso: string) => `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`,
  ratio: (x: number) => `${x >= 100 ? Math.round(x).toLocaleString("en-US") : x.toFixed(1)}×`,
};

/** Market-making firms a notice must never name. Full names where a word is also ordinary English ("jump", "amber"). */
export const NAMES_A_FIRM = /\b(wintermute|gsr|dwf(?: labs)?|keyrock|flowdesk|amber group|jump trading|jump crypto|cumberland|kairon labs|gotbit)\b/i;
