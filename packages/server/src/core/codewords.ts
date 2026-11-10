/**
 * Speakable codewords for permission verdicts. A pending permission request gets one fresh
 * codeword; the voice model must say "Approving <codeword>" or "Denying <codeword>" so the
 * router can tell a verdict for *this* request from stray speech or a stale earlier verdict.
 *
 * A codeword is two words, one from each list below ("copper falcon"), so the space holds
 * 64 × 64 = 4,096 codewords. That size is chosen against text that merely has to be read out:
 * an approval phrase is at least 20 characters, so one 900-character `say` can list at most about
 * 40 of them, under 1% of the space, where a single list of two dozen words fit in one reply.
 * The bridge also refuses `say` text that contains the pending codeword, and holds `say` while a
 * permission is pending, so a listing never reaches the model while it could match.
 *
 * Words are common, two or three syllables, and phonetically distinct within each list. Short
 * words a transcriber might split or hear as other words ("icy" as "I see") are left out, as are
 * words that mean something in a permission answer ("safe", "okay").
 */
import { randomInt } from "node:crypto";

/** The first word of a codeword. */
export const CODEWORD_ADJECTIVES: readonly string[] = [
  "amber", "arctic", "autumn", "azure", "bronze", "cedar", "cobalt", "copper",
  "coral", "cosmic", "crimson", "crystal", "dusty", "emerald", "frosty", "gentle",
  "golden", "granite", "hazel", "hidden", "hollow", "humble", "indigo", "ivory",
  "jolly", "lemon", "lilac", "lively", "lucky", "lunar", "magic", "marble",
  "mellow", "misty", "mossy", "olive", "orange", "pearly", "polar", "purple",
  "rosy", "ruby", "rusty", "sandy", "scarlet", "silent", "silver", "snowy",
  "solar", "sunny", "tawny", "tidal", "velvet", "violet", "wandering", "windy",
  "wintry", "wooden", "woolly", "zesty", "breezy", "cloudy", "dappled", "fiery",
];

/** The second word of a codeword. */
export const CODEWORD_NOUNS: readonly string[] = [
  "anchor", "badger", "beacon", "bison", "blossom", "canyon", "cactus", "comet",
  "condor", "coyote", "cricket", "dolphin", "eagle", "falcon", "ferret", "forest",
  "fossil", "garden", "gecko", "geyser", "glacier", "harbor", "heron", "island",
  "jaguar", "kettle", "koala", "lagoon", "lantern", "lemur", "lizard", "lobster",
  "magnet", "meadow", "meteor", "mountain", "nebula", "otter", "panda", "parrot",
  "pebble", "pelican", "penguin", "planet", "puffin", "rabbit", "raven", "river",
  "rocket", "salmon", "sparrow", "spider", "summit", "thunder", "tiger", "tulip",
  "turtle", "valley", "walrus", "willow", "zebra", "volcano", "orchard", "acorn",
];

/** How many distinct codewords {@link pickCodeword} can return. */
export const CODEWORD_SPACE_SIZE = CODEWORD_ADJECTIVES.length * CODEWORD_NOUNS.length;

/** A uniformly random codeword, two words separated by one space. */
function randomCodeword(): string {
  const adjective = CODEWORD_ADJECTIVES[randomInt(CODEWORD_ADJECTIVES.length)] ?? "amber";
  const noun = CODEWORD_NOUNS[randomInt(CODEWORD_NOUNS.length)] ?? "falcon";
  return `${adjective} ${noun}`;
}

/** Picks a random codeword different from `avoid` (the previous request's codeword). */
export function pickCodeword(avoid: string | null = null): string {
  for (;;) {
    const codeword = randomCodeword();
    if (codeword !== avoid) return codeword;
  }
}
