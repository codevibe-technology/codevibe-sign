/**
 * The rules for a name that is printed on the public verify page and read by an operator in
 * a terminal: an organisation, a contact person, the customer a platform seals for. A name
 * must be what it looks like. Nothing in it may be invisible, change the direction of the
 * text around it, or pass for letters of another alphabet.
 */

/**
 * Scripts that write real words with a zero-width joiner or non-joiner: the scripts of India
 * and its neighbours, where they choose the form of a conjunct, and Arabic script, where
 * Urdu, Persian and others use the non-joiner between letters.
 */
const JOINER_SCRIPTS = [
  /\p{Script=Devanagari}/u,
  /\p{Script=Bengali}/u,
  /\p{Script=Gurmukhi}/u,
  /\p{Script=Gujarati}/u,
  /\p{Script=Oriya}/u,
  /\p{Script=Tamil}/u,
  /\p{Script=Telugu}/u,
  /\p{Script=Kannada}/u,
  /\p{Script=Malayalam}/u,
  /\p{Script=Sinhala}/u,
  /\p{Script=Arabic}/u,
];

/** The sign that removes the vowel of a consonant, in the scripts above that have one. */
const VIRAMA = /[\u094D\u09CD\u0A4D\u0ACD\u0B4D\u0BCD\u0C4D\u0CCD\u0D3B\u0D3C\u0D4D\u0DCA]/u;

const ZWNJ = '\u200C';
const ZWJ = '\u200D';
const isJoiner = (character: string | undefined) => character === ZWNJ || character === ZWJ;

const LETTER = /^\p{L}$/u;
const MARK = /^\p{M}$/u;
const INHERITED = /^\p{Script=Inherited}$/u;
const CONTROL_OR_FORMAT = /^[\p{Cc}\p{Cf}]$/u;
/** Private use, unassigned and lone surrogates: nothing a reader can be sure of seeing. */
const NO_CHARACTER = /^[\p{Co}\p{Cn}\p{Cs}]$/u;
/**
 * Letters and symbols by category that draw nothing: the Hangul fillers, the Khmer inherent
 * vowels, the combining grapheme joiner and the blank Braille pattern.
 */
const BLANK = /^(?:[\u115F\u1160\u2800\u3164\uFFA0]|\u034F|\u17B4|\u17B5)$/u;
/** Variation selectors, the Mongolian ones included. */
const VARIATION_SELECTOR = /^[\uFE00-\uFE0F\u180B-\u180D\u180F\u{E0100}-\u{E01EF}]$/u;
const EMOJI_SELECTOR = /^[\uFE0E\uFE0F]$/u;
const PICTOGRAPH = /^\p{Extended_Pictographic}$/u;

/** How many combining marks may follow one another. Real words stay well under it. */
export const MAX_MARKS_IN_A_ROW = 4;

const codePoint = (character: string) =>
  `U+${(character.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')}`;

/** A name as it is stored and compared: one form per character, single spaces, no edges. */
export const normalName = (value: string) => value.normalize('NFKC').replace(/\s+/g, ' ').trim();

/**
 * The joiner script a character belongs to, or -1. A mark that takes its script from the
 * letter it sits on (most Arabic vowel signs, for one) is judged by that letter.
 */
function joinerScript(characters: string[], index: number): number {
  let at = index;
  while (at >= 0 && (isJoiner(characters[at]) || INHERITED.test(characters[at]!))) at -= 1;
  const base = characters[at];
  if (base === undefined || !(LETTER.test(base) || MARK.test(base))) return -1;
  return JOINER_SCRIPTS.findIndex((script) => script.test(base));
}

/**
 * A zero-width joiner or non-joiner is part of a word in two places only. Between two
 * letters or marks of the same joiner script. And, for the joiner, after a virama at the end
 * of a word, which is how Malayalam chillu letters and the Bengali khanda ta were written
 * before they had characters of their own. Anywhere else (at the start, beside a space, a
 * digit, Latin or another joiner, or between two scripts) it only hides something.
 */
function joinerInPlace(characters: string[], index: number): boolean {
  const before = characters[index - 1];
  const after = characters[index + 1];
  if (before === undefined || isJoiner(before) || !(LETTER.test(before) || MARK.test(before))) {
    return false;
  }
  const script = joinerScript(characters, index - 1);
  if (script === -1) return false;
  if (after === undefined || after === ' ') {
    // The virama has to sit on a letter of its own script.
    const letter = characters[index - 2];
    return (
      characters[index] === ZWJ &&
      VIRAMA.test(before) &&
      letter !== undefined &&
      LETTER.test(letter) &&
      JOINER_SCRIPTS[script]!.test(letter)
    );
  }
  if (isJoiner(after) || !(LETTER.test(after) || MARK.test(after))) return false;
  // A mark right after the joiner sits on the letter before it, so it is of that script.
  return INHERITED.test(after) || JOINER_SCRIPTS[script]!.test(after);
}

const LATIN = /\p{Script=Latin}/u;
const LOOKALIKE_SCRIPTS: [string, RegExp][] = [
  ['Cyrillic', /\p{Script=Cyrillic}/u],
  ['Greek', /\p{Script=Greek}/u],
];
const WORD = /[\p{L}\p{M}]+/gu;

export interface MixedWord {
  word: string;
  /** The script the word mixes Latin with. */
  script: string;
  /** Every character of the word with its code point, for someone who cannot see the difference. */
  codePoints: string;
}

/**
 * Words that mix Latin letters with Cyrillic or Greek ones. Many letters of those alphabets
 * look the same, so such a word can read as a name it is not.
 */
export function mixedScriptWords(value: string): MixedWord[] {
  const found: MixedWord[] = [];
  for (const [word] of value.matchAll(WORD)) {
    if (!LATIN.test(word)) continue;
    const other = LOOKALIKE_SCRIPTS.find(([, script]) => script.test(word));
    if (!other) continue;
    found.push({
      word,
      script: other[0],
      codePoints: Array.from(word, (character) => `${character} ${codePoint(character)}`).join(
        ', ',
      ),
    });
  }
  return found;
}

/** Where in the name a character is, in words a person can find it by. */
function place(characters: string[], index: number): string {
  const before = characters
    .slice(Math.max(0, index - 12), index)
    .filter((character) => !CONTROL_OR_FORMAT.test(character) && !NO_CHARACTER.test(character))
    .join('');
  return before ? `after "${before}"` : 'at the start';
}

/**
 * What is wrong with a name, in words for the person who typed it, naming the character that
 * is refused; null when the name can be printed as it is.
 */
export function nameProblem(value: string): string | null {
  const characters = Array.from(value);
  let marks = 0;
  for (const [index, character] of characters.entries()) {
    const where = place(characters, index);
    const refuse = (what: string) =>
      `The name holds ${what}, ${codePoint(character)}, ${where}. Remove it and type the name as plain text.`;
    if (isJoiner(character)) {
      if (!joinerInPlace(characters, index)) {
        return refuse('an invisible joining character outside a word that is written with one');
      }
      continue;
    }
    if (CONTROL_OR_FORMAT.test(character)) return refuse('an invisible or control character');
    if (NO_CHARACTER.test(character)) {
      return refuse('a character that is not a letter of any script');
    }
    if (BLANK.test(character)) return refuse('a character that draws nothing');
    if (VARIATION_SELECTOR.test(character)) {
      const base = characters[index - 1];
      if (!(EMOJI_SELECTOR.test(character) && base !== undefined && PICTOGRAPH.test(base))) {
        return refuse('an invisible variation selector');
      }
      continue;
    }
    if (MARK.test(character)) {
      marks += 1;
      if (marks > MAX_MARKS_IN_A_ROW) {
        return refuse(`more than ${MAX_MARKS_IN_A_ROW} combining marks in a row, the last one`);
      }
    } else {
      marks = 0;
    }
  }
  const [mixed] = mixedScriptWords(value);
  if (mixed) {
    return `The word "${mixed.word}" mixes Latin letters with ${mixed.script} ones (${mixed.codePoints}). Type the whole word in one alphabet.`;
  }
  return null;
}

/** Whether a name can be printed as it is on the public verify page. */
export const printableName = (value: string) => nameProblem(value) === null;

/**
 * Text for a terminal: control and format characters are taken out, so nothing a user typed
 * can move the cursor, change colours, rewrite the line above or hide part of itself.
 */
export const forTerminal = (value: string) => value.replace(/[\p{Cc}\p{Cf}\p{Co}\p{Cs}]/gu, '');
