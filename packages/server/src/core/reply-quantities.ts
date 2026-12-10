/**
 * Quantities that carry part of a reply's meaning. Recognizes digits and common English counts
 * so a change in value cannot hide behind a good word match. A list recited without units can
 * still be shortened like other reply text.
 */
import { contentStems } from "./content-words.js";

/** Cardinal values below twenty, indexed by their spoken form. */
const CARDINALS: readonly string[] = [
  "zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten",
  "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen",
];

/** Spoken multiples of ten from twenty through ninety. */
const TENS: readonly string[] = ["twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];

/** Place values above a hundreds group, in descending order. */
const SCALES: ReadonlyMap<string, number> = new Map([["billion", 1e9], ["million", 1e6], ["thousand", 1e3]]);

/** A count up to 99 before any scale word or unit. */
const SMALL_COUNT = `(?:${TENS.join("|")})(?:[ -](?:${CARDINALS.slice(1, 10).join("|")})\\b)?|${CARDINALS.join("|")}`;

/** A spoken hundreds group, with or without its hundreds place. */
const HUNDREDS = `(?:(?:${CARDINALS.slice(1, 10).join("|")}) hundred(?: (?:and )?(?:${SMALL_COUNT})\\b)?|${SMALL_COUNT})`;

/** A spoken count across named scales, or the usual paraphrase for two. */
const SPOKEN_COUNT = `(?:${HUNDREDS}(?: (?:${[...SCALES.keys()].join("|")})\\b(?: (?:and )?${HUNDREDS}\\b)?)*|(?:a )?couple)`;

/** Unitless enumeration can be abbreviated, as in “one, two, three, … fifteen”. */
const RECITED_LIST = new RegExp(`\\b${SPOKEN_COUNT}\\b(?:,\\s*${SPOKEN_COUNT}\\b){2,}(?!\\s+\\p{L})`, "gu");

/** A digit value or a spoken count and its optional unit. */
const QUANTITY = new RegExp(
  `(?<![\\p{L}\\p{N}])(?:(?<digits>[+-]?[0-9]+(?:,[0-9]{3})*(?:\\.[0-9]+)?)(?![\\p{L}\\p{N}])|(?<spoken>(?:minus )?${SPOKEN_COUNT})\\b)(?:\\s+(?:of\\s+)?)?(?<unit>%|\\p{L}+)?`,
  "gu",
);

/** A quantity's normalized value and the unit that associates it with an assertion. */
export interface ReplyQuantity {
  readonly value: string;
  readonly unit: string;
}

/** Value shared by equivalent count spellings, without rounding decimal or large digit values. */
function spokenValue(spoken: string): string {
  if (spoken.endsWith("couple")) return "2";
  let total = 0;
  let group = 0;
  for (const word of spoken.split(/[ -]/u)) {
    const scale = SCALES.get(word);
    const tens = TENS.indexOf(word);
    if (scale !== undefined) {
      total += group * scale;
      group = 0;
    } else if (word === "hundred") group *= 100;
    else if (tens >= 0) group += (tens + 2) * 10;
    else group += Math.max(CARDINALS.indexOf(word), 0);
  }
  return String((spoken.startsWith("minus ") ? -1 : 1) * (total + group));
}

/** Digit values and spoken counts, with a unit where one is stated. */
export function replyQuantities(text: string): readonly ReplyQuantity[] {
  const quantities: ReplyQuantity[] = [];
  const speech = text.toLowerCase().replace(RECITED_LIST, " ");
  for (const match of speech.matchAll(QUANTITY)) {
    const digits = match.groups?.["digits"];
    const spoken = match.groups?.["spoken"] ?? "";
    const unitText = match.groups?.["unit"] ?? "";
    const [unit = ""] = contentStems(unitText === "%" ? "percent" : unitText);
    // Bare “one” can be a pronoun. An explicit unit or exit status makes its value material.
    if (spoken === "one" && unit === "" && !/\b(?:code|status)\s*$/u.test(speech.slice(0, match.index))) continue;
    const value = digits === undefined ? spokenValue(spoken)
      : digits.replaceAll(",", "").replace(/^\+/u, "").replace(/^(-?)0+(?=\d)/u, "$1").replace(/(\.\d*?)0+$/u, "$1").replace(/\.$/u, "");
    quantities.push({ value, unit });
  }
  return quantities;
}
