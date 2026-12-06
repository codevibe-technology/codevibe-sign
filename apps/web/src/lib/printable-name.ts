/**
 * The rules for a name that is printed on the public verify page and read by an operator in
 * a terminal: an organisation, a contact person, the customer a platform seals for. A name
 * must be what it looks like, and the way it is written on a GST or company registration:
 * in English or an Indian language. Nothing in it may be invisible, change the direction of
 * the text around it, or pass for letters of another alphabet.
 */

/**
 * The scripts of India and its neighbours that a name may be written in, beside Latin. Words
 * in them are written with a zero-width joiner or non-joiner in a few known places.
 */
const INDIC_SCRIPTS = [
  /^\p{Script=Devanagari}$/u,
  /^\p{Script=Bengali}$/u,
  /^\p{Script=Gurmukhi}$/u,
  /^\p{Script=Gujarati}$/u,
  /^\p{Script=Oriya}$/u,
  /^\p{Script=Tamil}$/u,
  /^\p{Script=Telugu}$/u,
  /^\p{Script=Kannada}$/u,
  /^\p{Script=Malayalam}$/u,
  // Santali and Manipuri, both languages of the Constitution's Eighth Schedule.
  /^\p{Script=Ol_Chiki}$/u,
  /^\p{Script=Meetei_Mayek}$/u,
  /^\p{Script=Sinhala}$/u,
];
const SINHALA = INDIC_SCRIPTS.length - 1;
/** Urdu, and with it Persian and Arabic, which write a non-joiner between letters. */
const ARABIC = /^\p{Script=Arabic}$/u;
const LATIN = /^\p{Script=Latin}$/u;
/** Digits, punctuation, symbols and marks that belong to no one script. */
const SHARED = /^[\p{Script=Common}\p{Script=Inherited}]$/u;

/** The sign that removes the vowel of a consonant, in the Indic scripts above. */
const VIRAMA = /^[\u094D\u09CD\u0A4D\u0ACD\u0B4D\u0BCD\u0C4D\u0CCD\u0D3B\u0D3C\u0D4D\u0DCA]$/u;
/**
 * The letter ra of those scripts. A joiner between it and a virama asks for a form of its
 * own: the Devanagari eyelash ra, ra with ya-phalaa in Bengali, ra before a conjunct in
 * Kannada.
 */
const RA =
  /^[\u0930\u0931\u09B0\u09F0\u0A30\u0AB0\u0B30\u0BB0\u0BB1\u0C30\u0C31\u0CB0\u0CB1\u0D30\u0D31\u0DBB]$/u;

/** The dot under a letter that makes another sound of it: za from ja, fa from pha. */
const NUKTA = /^[\u093C\u09BC\u0A3C\u0ABC\u0B3C\u0CBC]$/u;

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
 * vowels, the combining grapheme joiner, the blank Braille pattern, the null notehead, the
 * Khitan filler and the object replacement character.
 */
const BLANK =
  /^(?:[\u115F\u1160\u2800\u3164\uFFA0\uFFFC\u{1D159}]|\u034F|\u17B4|\u17B5|\u{16FE4})$/u;
/** Variation selectors, the Mongolian ones included. */
const VARIATION_SELECTOR = /^[\uFE00-\uFE0F\u180B-\u180D\u180F\u{E0100}-\u{E01EF}]$/u;
const EMOJI_SELECTOR = /^[\uFE0E\uFE0F]$/u;
const PICTOGRAPH = /^\p{Extended_Pictographic}$/u;
/** The Arabic stretching stroke. One or two are a way of writing; more only make a name longer. */
const TATWEEL = '\u0640';

/** How many combining marks may follow one another. Real words stay well under it. */
export const MAX_MARKS_IN_A_ROW = 4;
export const MAX_TATWEELS_IN_A_ROW = 2;

/** What a name must be, in the words shown to the person who typed it. */
export const NAME_RULE =
  'Write the name exactly as on your GST or company registration, in English or an Indian language.';

const codePoint = (character: string) =>
  `U+${(character.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')}`;

/** A name as it is stored and compared: one form per character, single spaces, no edges. */
export const normalName = (value: string) => value.normalize('NFKC').replace(/\s+/g, ' ').trim();

const isLetterOrMark = (character: string | undefined): character is string =>
  character !== undefined && (LETTER.test(character) || MARK.test(character));

/** The Indic script of a character, or -1. */
const indicScript = (character: string) =>
  INDIC_SCRIPTS.findIndex((script) => script.test(character));

/**
 * The letter a position belongs to: a mark that takes its script from the letter it sits on
 * (most Arabic vowel signs, for one) is judged by that letter.
 */
function baseOf(characters: string[], index: number): string | undefined {
  let at = index;
  while (at >= 0 && INHERITED.test(characters[at]!)) at -= 1;
  return characters[at];
}

/**
 * A zero-width joiner or non-joiner changes how the letters around it are drawn, and in most
 * places it changes nothing that can be seen, which makes two names that look the same and
 * are not. So it is taken only where it is part of how a word is written:
 *
 * - In an Indic script, after a virama that sits on a letter of that script. What follows is
 *   a letter or mark of the same script (the joiner chooses the form of a conjunct), or
 *   anything that is not a letter: a space, punctuation, a symbol or the end. That is how
 *   Malayalam chillu letters and the Bengali khanda ta were written before they had
 *   characters of their own, and how a word-final halant is kept visible. The letter under
 *   the virama may carry a nukta.
 * - In an Indic script, a joiner between ra and a virama (eyelash ra and its relatives), and
 *   in Sinhala between any letter and the virama, which is how touching letters are asked for.
 * - In Arabic script, a non-joiner between two letters, as Urdu and Persian write.
 *
 * Never two in a row, and never beside Latin.
 */
function joinerInPlace(characters: string[], index: number): boolean {
  const joiner = characters[index];
  const before = characters[index - 1];
  const after = characters[index + 1];
  if (before === undefined || isJoiner(before) || isJoiner(after) || !isLetterOrMark(before)) {
    return false;
  }
  const base = baseOf(characters, index - 1);
  if (base === undefined || !isLetterOrMark(base)) return false;

  if (ARABIC.test(base)) {
    // A mark right after the non-joiner sits on the letter before it.
    return (
      joiner === ZWNJ && isLetterOrMark(after) && (ARABIC.test(after) || INHERITED.test(after))
    );
  }

  const script = indicScript(base);
  if (script === -1) return false;
  const ofScript = (character: string | undefined) =>
    character !== undefined && INDIC_SCRIPTS[script]!.test(character);

  if (VIRAMA.test(before)) {
    // The virama sits on a letter of the script, or on a letter with a nukta.
    const under = characters[index - 2];
    const letter =
      under !== undefined && NUKTA.test(under) && ofScript(under) ? characters[index - 3] : under;
    if (!ofScript(letter) || !LETTER.test(letter!)) return false;
    return !isLetterOrMark(after) || ofScript(after);
  }
  // Before a virama: ra in every script, any letter in Sinhala.
  return (
    joiner === ZWJ &&
    after !== undefined &&
    VIRAMA.test(after) &&
    ofScript(after) &&
    LETTER.test(before) &&
    (RA.test(before) || script === SINHALA)
  );
}

/** Where in the name a character is, in words a person can find it by. */
function place(characters: string[], index: number): string {
  const before = characters
    .slice(Math.max(0, index - 12), index)
    .filter((character) => !CONTROL_OR_FORMAT.test(character) && !NO_CHARACTER.test(character))
    .join('');
  return before ? `after "${before}"` : 'at the start';
}

/** Units that NFKC turns into Greek letters, with what to write in their place. */
const UNIT_LETTERS: Record<string, string> = {
  '\u03BC': 'Write \u00B5 as u (or micro).',
  '\u03A9': 'Write \u2126 as Ohm.',
};

const allowedScript = (character: string) =>
  LATIN.test(character) ||
  SHARED.test(character) ||
  ARABIC.test(character) ||
  indicScript(character) !== -1;

/**
 * Characters that belong to no script and draw a plain upright stroke: the danda that ends a
 * sentence in Indian scripts, the divides sign and the box-drawing line. Between two English
 * letters each reads as a lowercase L or a capital I.
 */
const STROKE = /^[\u0964\u2223\u2502]$/u;
const isLatinLetter = (character: string | undefined) =>
  character !== undefined && LETTER.test(character) && LATIN.test(character);
const isWordCharacter = (character: string) =>
  /^[\p{L}\p{M}\p{N}]$/u.test(character) || STROKE.test(character) || isJoiner(character);

interface MixedWord {
  word: string;
  /** The characters that are not English ones, with their code points. */
  strangers: string;
}

/**
 * Words that mix English letters with letters, signs or digits of an Indic script or of
 * Arabic, or that hold an upright stroke between two English letters. Many of those
 * characters are a ring or a stroke: a Devanagari, Gujarati, Tamil or Telugu zero, the
 * Malayalam and Oriya letters tha, the Arabic-Indic five, alef. Inside an English word they
 * read as o, l or I. A word in English beside a word in an Indian script is how many names
 * are written, and stays allowed.
 */
function mixedWords(characters: string[]): MixedWord[] {
  const found: MixedWord[] = [];
  let start = 0;
  while (start < characters.length) {
    if (!isWordCharacter(characters[start]!)) {
      start += 1;
      continue;
    }
    let end = start;
    while (end < characters.length && isWordCharacter(characters[end]!)) end += 1;
    const word = characters.slice(start, end);
    if (word.some((character) => isLatinLetter(character))) {
      const strangers = word.filter(
        (character, index) =>
          ARABIC.test(character) ||
          indicScript(character) !== -1 ||
          (STROKE.test(character) &&
            isLatinLetter(word[index - 1]) &&
            isLatinLetter(word[index + 1])),
      );
      if (strangers.length > 0) {
        found.push({
          word: word.join(''),
          strangers: [...new Set(strangers)]
            .map((character) => `"${character}" ${codePoint(character)}`)
            .join(', '),
        });
      }
    }
    start = end;
  }
  return found;
}

/**
 * What is wrong with a name, in words for the person who typed it, naming the character that
 * is refused; null when the name can be printed as it is. The name is judged as a whole: a
 * letter of any script but Latin, the Indic scripts and Arabic is refused wherever it stands,
 * because whole words in Cyrillic, Greek, Armenian, Cherokee and others read as Latin ones.
 */
export function nameProblem(value: string): string | null {
  const characters = Array.from(value);
  let marks = 0;
  let tatweels = 0;
  for (const [index, character] of characters.entries()) {
    const where = place(characters, index);
    const refuse = (what: string) =>
      `The name holds ${what}, ${codePoint(character)}, ${where}. Remove it and type the name as plain text.`;
    if (isJoiner(character)) {
      if (!joinerInPlace(characters, index)) {
        return refuse('an invisible joining character where no word is written with one');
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
    if (!allowedScript(character)) {
      const unit = UNIT_LETTERS[character];
      if (unit) return `${unit} ${NAME_RULE}`;
      return `${NAME_RULE} "${character}" (${codePoint(character)}), ${where}, is a letter of another alphabet.`;
    }
    if (MARK.test(character)) {
      marks += 1;
      if (marks > MAX_MARKS_IN_A_ROW) {
        return refuse(`more than ${MAX_MARKS_IN_A_ROW} combining marks in a row, the last one`);
      }
    } else {
      marks = 0;
    }
    // Counted across the marks between them: a vowel sign on each stroke starts no new run.
    if (character === TATWEEL) tatweels += 1;
    else if (!MARK.test(character)) tatweels = 0;
    if (character === TATWEEL && tatweels > MAX_TATWEELS_IN_A_ROW) {
      return refuse(
        `more than ${MAX_TATWEELS_IN_A_ROW} stretching strokes (tatweel) in a row, the last one`,
      );
    }
  }
  const [mixed] = mixedWords(characters);
  if (mixed) {
    return `The word "${mixed.word}" mixes English letters with characters of another script (${mixed.strangers}). Write the whole word in one script. ${NAME_RULE}`;
  }
  return null;
}

/**
 * What is wrong with a name as it was sent, before it is cleaned: a byte order mark is
 * refused here, because trimming takes it for white space and would hide that it was there.
 */
export function sentNameProblem(sent: string): string | null {
  if (sent.includes('\uFEFF')) {
    return 'The name holds an invisible character, U+FEFF. Remove it and type the name as plain text.';
  }
  return nameProblem(normalName(sent));
}

/** Whether a name can be printed as it is on the public verify page. */
export const printableName = (value: string) => nameProblem(value) === null;

export interface UnusualWord {
  word: string;
  /** Every character of the word with its code point, for someone who cannot see the difference. */
  codePoints: string;
}

const WORD = /[\p{L}\p{M}\p{N}]+/gu;
const isAscii = (character: string) => (character.codePointAt(0) ?? 0) < 0x80;

/**
 * Words of a name that hold a letter outside plain English letters and outside the Indic
 * scripts and Arabic: an accented or rare Latin letter, or, in a name stored before the
 * rule above, a letter of another alphabet. Such a letter can be one that looks like a plain
 * one, so an operator is shown every character of the word with its code point.
 */
export function mixedScriptWords(value: string): UnusualWord[] {
  const spelled = (word: string) =>
    Array.from(word, (character) => `${character} ${codePoint(character)}`).join(', ');
  const found = new Map<string, UnusualWord>();
  // An English word with characters of an Indic script or Arabic in it, or a stroke that
  // passes for a letter.
  for (const mixed of mixedWords(Array.from(value))) {
    found.set(mixed.word, { word: mixed.word, codePoints: spelled(mixed.word) });
  }
  for (const [word] of value.matchAll(WORD)) {
    const unusual = Array.from(word).some(
      (character) =>
        isLetterOrMark(character) &&
        !isAscii(character) &&
        !ARABIC.test(character) &&
        indicScript(character) === -1 &&
        // A mark on an Indic or Arabic letter is part of that word.
        !(INHERITED.test(character) && !LATIN.test(word.normalize('NFD')[0] ?? '')),
    );
    if (unusual && !found.has(word)) found.set(word, { word, codePoints: spelled(word) });
  }
  return [...found.values()];
}

/**
 * Text for a terminal. Control and format characters are taken out, so nothing a user typed
 * can move the cursor, change colours, rewrite the line above or hide part of itself. What
 * is invisible but may be part of a name is written out: a joiner as `<ZWJ>` or `<ZWNJ>`, a
 * character that draws nothing or a variation selector as `<U+XXXX>`.
 */
export const forTerminal = (value: string) =>
  Array.from(value, (character) => {
    if (character === ZWJ) return '<ZWJ>';
    if (character === ZWNJ) return '<ZWNJ>';
    if (BLANK.test(character) || VARIATION_SELECTOR.test(character)) {
      return `<${codePoint(character)}>`;
    }
    return /^[\p{Cc}\p{Cf}\p{Co}\p{Cs}]$/u.test(character) ? '' : character;
  }).join('');
