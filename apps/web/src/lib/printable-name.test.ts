import { describe, expect, it } from 'vitest';
import {
  forTerminal,
  MAX_MARKS_IN_A_ROW,
  mixedScriptWords,
  NAME_RULE,
  nameProblem,
  normalName,
  printableName,
  sentNameProblem,
} from './printable-name';
import { sealVerificationSchema } from './seal-service';

const cp = (...points: number[]) => String.fromCodePoint(...points);
const ZWJ = cp(0x200d);
const ZWNJ = cp(0x200c);

describe('a name that is printed for others to read', () => {
  it('takes names in English and in Indian languages', () => {
    for (const name of [
      'Acme Traders Private Limited',
      "O'Brien & Söhne GmbH (India) Pvt. Ltd.",
      'L&T Finance',
      'AT&T India',
      'TATA Consultancy',
      'आचार्य ट्रेडर्स प्राइवेट लिमिटेड',
      'কলকাতা ট্রেডার্স',
      'ਪੰਜਾਬ ਟ੍ਰੇਡਰਜ਼',
      'ગુજરાત ટ્રેડર્સ',
      'ଓଡ଼ିଶା ଟ୍ରେଡର୍ସ',
      'தமிழ் டிரேடர்ஸ்',
      'తెలుగు ట్రేడర్స్',
      'ಕನ್ನಡ ಟ್ರೇಡರ್ಸ್',
      'കേരള ട്രേഡേഴ്സ്',
      'ශ්\u200Dරී ලංකා',
      'اردو ٹریڈرز',
      'Tata टाटा Motors', // Latin with an Indian script is how many names are written
      'Acme ❤ Care 24x7',
      'Tiếng Việt Co',
    ]) {
      expect(nameProblem(name), name).toBeNull();
    }
  });

  it('refuses a letter of any other alphabet, wherever it stands in the name', () => {
    // Whole words and single letters that read as Latin ones and are not.
    const lookalikes: [string, string][] = [
      ['L&T with a Cyrillic te', `L&${cp(0x422)}`],
      ['AT&T with a Cyrillic te', `AT&${cp(0x422)}`],
      ['TATA wholly in Cyrillic', cp(0x422, 0x410, 0x422, 0x410)],
      ['TATA wholly in Greek', cp(0x3a4, 0x391, 0x3a4, 0x391)],
      ['Codevibe with an Armenian o', `C${cp(0x585)}devibe`],
      ['TATA with a Cherokee letter', `T${cp(0x13aa)}TA`],
      ['TATA with a Lisu letter', `T${cp(0xa4ee)}TA`],
      ['TATA with a Coptic letter', `T${cp(0x2c80)}TA`],
      ['Bank with a Cyrillic a', `State B${cp(0x430)}nk of India`],
      ['a Cyrillic word beside a Latin one', `Acme ${cp(0x420, 0x43e, 0x43c)}`],
      ['Korean', cp(0xd55c, 0xad6d)],
      ['Chinese', cp(0x516c, 0x53f8)],
      ['Thai', cp(0xe44, 0xe17, 0xe22)],
      ['Hebrew', cp(0x5e9, 0x5dc, 0x5d5, 0x5dd)],
    ];
    for (const [what, name] of lookalikes) {
      const problem = nameProblem(name);
      expect(problem, what).not.toBeNull();
      expect(problem!.startsWith(NAME_RULE), what).toBe(true);
      expect(problem, what).toMatch(/\(U\+[0-9A-F]{4,5}\)/);
    }
    expect(NAME_RULE).toBe(
      'Write the name exactly as on your GST or company registration, in English or an Indian language.',
    );
    expect(nameProblem(`L&${cp(0x422)}`)).toBe(
      `${NAME_RULE} "${cp(0x422)}" (U+0422), after "L&", is a letter of another alphabet.`,
    );
  });

  it('refuses an English word with characters of an Indian script or Arabic inside it', () => {
    // A ring or a stroke from another script reads as o, l or I in an English word.
    const words: [string, string, number][] = [
      ['Wipro with a Devanagari zero', `Wipr${cp(0x966)}`, 0x966],
      ['Infosys with a Devanagari zero', `Inf${cp(0x966)}sys`, 0x966],
      ['Google with the Malayalam letter ttha', `G${cp(0xd20, 0xd20)}gle`, 0xd20],
      ['Ola with the Oriya letter ttha', `${cp(0xb20)}la Cabs`, 0xb20],
      ['Flow with a Gujarati zero', `Fl${cp(0xae6)}w`, 0xae6],
      ['Zomato with a Telugu zero', `Zom${cp(0xc66)}to`, 0xc66],
      ['Zero with a Tamil zero', `Zer${cp(0xbe6)}`, 0xbe6],
      ['Wipro with an Arabic-Indic five', `Wipr${cp(0x665)}`, 0x665],
      ['Reliance with an alef', `Re${cp(0x627)}iance`, 0x627],
      ['Reliance with a danda', `Re${cp(0x964)}iance`, 0x964],
      ['Reliance with a divides sign', `Re${cp(0x2223)}iance`, 0x2223],
      ['Reliance with a box-drawing line', `Re${cp(0x2502)}iance`, 0x2502],
      ['a second word of a longer name', `Tata Inf${cp(0x966)}sys Limited`, 0x966],
      ['a Devanagari vowel sign on an English letter', `Tat${cp(0x93e)}`, 0x93e],
    ];
    for (const [what, name, stranger] of words) {
      const problem = nameProblem(name);
      expect(problem, what).toContain('mixes English letters with characters of another script');
      expect(problem, what).toContain(
        `"${cp(stranger)}" U+${stranger.toString(16).toUpperCase().padStart(4, '0')}`,
      );
      expect(problem, what).toContain(NAME_RULE);
      // An operator is warned about the same word in a name stored earlier.
      expect(mixedScriptWords(name), what).toHaveLength(1);
    }
    expect(nameProblem(`Wipr${cp(0x966)}`)).toBe(
      `The word "Wipr${cp(0x966)}" mixes English letters with characters of another script ("${cp(0x966)}" U+0966). Write the whole word in one script. ${NAME_RULE}`,
    );

    // An English word beside a word in an Indian script is how many names are written.
    for (const name of [
      'Tata टाटा Motors',
      'Tata-टाटा',
      'टाटा (Tata)',
      'टाटा24 और 24x7',
      'Acme 24 टाटा',
      `राम${cp(0x964)} Shyam`, // a danda where it belongs, after a Hindi word
      `राम ${cp(0x964)} श्याम`,
      `Acme ${cp(0x2223)} Traders`, // a stroke that stands alone is not inside a word
      `Acme${cp(0x2502)} Traders`,
      'اردو Traders',
    ]) {
      expect(nameProblem(name), name).toBeNull();
      expect(mixedScriptWords(name), name).toEqual([]);
    }
  });

  it('takes names in Santali and Manipuri', () => {
    expect(nameProblem(cp(0x1c65, 0x1c5f, 0x1c71, 0x1c5b, 0x1c5f, 0x1c72, 0x1c64))).toBeNull();
    expect(nameProblem(cp(0xabc3, 0xabc5, 0xabe4, 0xabc4, 0xabe8, 0xabd4))).toBeNull();
    expect(nameProblem(`${cp(0xabc3, 0xabc5, 0xabe4)} Traders`)).toBeNull();
    // Inside an English word their letters are strangers like any other.
    expect(nameProblem(`Acm${cp(0x1c5b)}`)).toContain('mixes English letters');
  });

  it('says how to write a micro or an ohm sign', () => {
    // NFKC turns the micro sign and the ohm sign into Greek letters.
    const MICRO = cp(0xb5);
    const OHM = cp(0x2126);
    expect(sentNameProblem(`${MICRO}Tech Systems`)).toBe(
      `Write ${MICRO} as u (or micro). ${NAME_RULE}`,
    );
    expect(sentNameProblem(`10 ${OHM} Labs`)).toBe(`Write ${OHM} as Ohm. ${NAME_RULE}`);
    // The Greek letters themselves get the same advice.
    expect(sentNameProblem(`${cp(0x3bc)}Tech`)).toContain('or micro');
    expect(sentNameProblem('uTech Systems')).toBeNull();
  });

  it('takes a joiner after a virama, to choose the form of a conjunct', () => {
    for (const name of [
      `श्री रक्${ZWJ}षा ट्रेडर्स`,
      `हर्${ZWNJ}ष एंटरप्राइज़ेज़`,
      `കേരള സോഫ്റ്റ്${ZWNJ}വെയർ`,
      `നന്${ZWJ}മ ട്രേഡേഴ്സ്`,
      `ශ්${ZWJ}රී ලංකා`,
    ]) {
      expect(nameProblem(name), name).toBeNull();
    }
  });

  it('takes a joiner after a virama at the end of a word, whatever follows the word', () => {
    // Malayalam chillu letters and the Bengali khanda ta as they were written before they
    // had characters of their own, and a Devanagari halant kept visible at the end of a word.
    for (const name of [
      `അവന്${ZWJ}`,
      `അവന്${ZWJ} ട്രേഡേഴ്സ്`,
      `ഗോള്${ZWJ}ഡ് (മലബാര്${ZWJ})`,
      `മലബാര്${ZWJ}, കൊച്ചി`,
      `മലബാര്${ZWJ}-കൊച്ചി`,
      `মলবার্${ZWJ}.`,
      `উত্${ZWJ} সব`,
      `श्रीमान्${ZWNJ}`,
      `श्रीमान्${ZWNJ} ट्रेडर्स`,
      `മലബാര്${ZWJ} & Co.`,
      `മലബാര്${ZWJ}/2`,
    ]) {
      expect(nameProblem(name), name).toBeNull();
    }
    // The virama has to be there, on a letter of its own script.
    expect(printableName(`അവന${ZWJ}`)).toBe(false);
    expect(printableName(`അവന${ZWJ} ട്രേഡേഴ്സ്`)).toBe(false);
    expect(printableName(`${ZWJ}അവന്`)).toBe(false);
    expect(printableName(`Acme${cp(0x94d)}${ZWJ}`)).toBe(false);
    // And a Latin letter after it is another word glued on.
    expect(printableName(`മലബാര്${ZWJ}Acme`)).toBe(false);
  });

  it('takes a joiner after a virama on a letter with a nukta', () => {
    const NUKTA = { deva: cp(0x93c), beng: cp(0x9bc), guru: cp(0xa3c) };
    const VIRAMA = { deva: cp(0x94d), beng: cp(0x9cd), guru: cp(0xa4d) };
    for (const name of [
      // software: pha, nukta, virama, non-joiner, tta
      `सॉ${cp(0x92b)}${NUKTA.deva}${VIRAMA.deva}${ZWNJ}टवेयर`,
      // zyada: ja, nukta, virama, joiner, ya
      `${cp(0x91c)}${NUKTA.deva}${VIRAMA.deva}${ZWJ}यादा`,
      // borda: dda, nukta, virama, non-joiner, da
      `ব${cp(0x9a1)}${NUKTA.beng}${VIRAMA.beng}${ZWNJ}দা`,
      // ja, nukta, virama, joiner, ya in Gurmukhi
      `${cp(0xa1c)}${NUKTA.guru}${VIRAMA.guru}${ZWJ}${cp(0xa2f)}`,
      // The same typed with the letters that carry their dot: stored decomposed.
      normalName(`${cp(0x95b)}${VIRAMA.deva}${ZWJ}यादा`),
      normalName(`ব${cp(0x9dc)}${VIRAMA.beng}${ZWNJ}দা`),
      normalName(`${cp(0xa5b)}${VIRAMA.guru}${ZWJ}${cp(0xa2f)}`),
      // And at the end of a word.
      `सा${cp(0x92b)}${NUKTA.deva}${VIRAMA.deva}${ZWNJ}`,
    ]) {
      expect(nameProblem(name), name).toBeNull();
    }
    // A nukta with no letter under it, or of another script, opens nothing.
    expect(printableName(`${NUKTA.deva}${VIRAMA.deva}${ZWJ}य`)).toBe(false);
    expect(printableName(`A${NUKTA.deva}${VIRAMA.deva}${ZWJ}`)).toBe(false);
    expect(printableName(`${cp(0x9a1)}${NUKTA.deva}${VIRAMA.deva}${ZWJ}य`)).toBe(false);
  });

  it('takes a joiner between ra and a virama, and in Sinhala before any virama', () => {
    expect(nameProblem(`द${cp(0x930)}${ZWJ}${cp(0x94d)}या`)).toBeNull(); // eyelash ra
    expect(nameProblem(`${cp(0x931)}${cp(0x94d)}${ZWJ}य`)).toBeNull(); // the same with rra
    expect(nameProblem(`${cp(0x9b0)}${ZWJ}${cp(0x9cd)}${cp(0x9af)}াব`)).toBeNull(); // Bengali
    expect(nameProblem(`${cp(0xcb0)}${ZWJ}${cp(0xccd)}ಕ`)).toBeNull(); // Kannada
    expect(nameProblem(`${cp(0xd9a)}${ZWJ}${cp(0xdca)}${cp(0xdc2)}`)).toBeNull(); // Sinhala
    // Any other Devanagari letter before a joiner and a virama draws the same without it.
    expect(printableName(`क${ZWJ}${cp(0x94d)}ष`)).toBe(false);
    // And a non-joiner there is not a form of anything.
    expect(printableName(`${cp(0x930)}${ZWNJ}${cp(0x94d)}य`)).toBe(false);
  });

  it('refuses a joiner between ordinary letters: the name would look the same without it', () => {
    for (const [why, name] of [
      ['a non-joiner inside a Devanagari word', `टा${ZWNJ}टा`],
      ['a joiner inside a Devanagari word', `टा${ZWJ}टा`],
      ['between two Devanagari consonants', `ट${ZWNJ}ट`],
      ['inside a Malayalam word', `കേ${ZWJ}രള`],
      ['inside a Tamil word', `தமி${ZWNJ}ழ்`],
      ['between Latin letters', `Ac${ZWJ}me Limited`],
      ['at the start', `${ZWJ}रक्षा ट्रेडर्स`],
      ['at the end without a virama', `रक्षा${ZWJ}`],
      ['after a space', `रक्षा ${ZWNJ}ट्रेडर्स`],
      ['between two scripts', `रक्${ZWJ}കേരള`],
      ['beside a digit', `रक्षा${ZWJ}9`],
    ] as const) {
      expect(nameProblem(name), why).toMatch(/U\+200[CD]/);
    }
    expect(nameProblem(`Ac${ZWJ}me Limited`)).toBe(
      'The name holds an invisible joining character where no word is written with one, U+200D, after "Ac". Remove it and type the name as plain text.',
    );
  });

  it('never takes two joiners in a row', () => {
    for (const name of [
      `रक्${ZWJ}${ZWJ}षा`,
      `रक्${ZWJ}${ZWNJ}षा`,
      `रक्${ZWNJ}${ZWNJ}षा`,
      `അവന്${ZWJ}${ZWJ}`,
      `അവന്${ZWJ}${ZWNJ} ട്രേഡേഴ്സ്`,
      `می${ZWNJ}${ZWNJ}خواهم`,
      `${cp(0x930)}${ZWJ}${ZWJ}${cp(0x94d)}य`,
    ]) {
      expect(printableName(name), name).toBe(false);
    }
  });

  it('takes a non-joiner between Arabic letters, as Urdu and Persian write', () => {
    expect(nameProblem(`می${ZWNJ}خواهم`)).toBeNull();
    // A vowel sign has no script of its own: it is judged by the letter it sits on.
    expect(nameProblem(`م${cp(0x64e)}${ZWNJ}ن`)).toBeNull();
    expect(nameProblem(`م${cp(0x651)}${ZWNJ}ن`)).toBeNull();
    expect(nameProblem(`م${ZWNJ}${cp(0x64e)}ن`)).toBeNull();
    // Not a joiner, not at an edge, not beside Latin; the same marks on a Latin letter do
    // not make it Arabic.
    expect(printableName(`می${ZWJ}خواهم`)).toBe(false);
    expect(printableName(`می${ZWNJ}`)).toBe(false);
    expect(printableName(`می${ZWNJ} خواهم`)).toBe(false);
    expect(printableName(`می${ZWNJ}Acme`)).toBe(false);
    expect(printableName(`a${cp(0x64e)}${ZWNJ}b`)).toBe(false);
    expect(printableName(`a${cp(0x301)}${ZWJ}b`)).toBe(false);
  });

  it('names the character it refuses and where it is', () => {
    expect(nameProblem(`Acme${cp(0x202e)}dtl knaB`)).toBe(
      'The name holds an invisible or control character, U+202E, after "Acme". Remove it and type the name as plain text.',
    );
    expect(nameProblem(`${cp(0x200b)}Acme`)).toContain('U+200B, at the start');
    expect(nameProblem(`Acme${cp(0x7)}`)).toContain('U+0007');
    // The place is given without the invisible characters before it.
    expect(nameProblem(`Ac${cp(0x200b)}me${cp(0x200b)}`)).toContain('U+200B, after "Ac"');
  });

  it('refuses characters that draw nothing', () => {
    for (const blank of [
      0x3164, 0x115f, 0x1160, 0xffa0, 0x2800, 0x34f, 0x17b4, 0x17b5, 0x1d159, 0x16fe4, 0xfffc,
    ]) {
      const problem = nameProblem(`Acme${cp(blank)}Limited`);
      expect(problem, blank.toString(16)).toContain('a character that draws nothing');
      expect(problem, blank.toString(16)).toContain(
        `U+${blank.toString(16).toUpperCase().padStart(4, '0')}`,
      );
    }
  });

  it('refuses private use, unassigned and lone surrogate code points', () => {
    expect(nameProblem(`Acme ${cp(0xe000)} Limited`)).toContain('U+E000');
    expect(nameProblem(`Acme ${cp(0xf0000)}`)).toContain('U+F0000');
    expect(nameProblem(`Acme ${cp(0x378)}`)).toContain('U+0378');
    expect(nameProblem(`Acme ${cp(0xe0080)}`)).toContain('U+E0080');
    expect(nameProblem(`Acme ${String.fromCharCode(0xd800)} Limited`)).toContain('U+D800');
    expect(nameProblem(`Acme ${String.fromCharCode(0xdfff)}`)).toContain('U+DFFF');
  });

  it('refuses a variation selector unless it follows an emoji', () => {
    const VS16 = cp(0xfe0f);
    expect(nameProblem(`Acme${VS16} Limited`)).toContain('an invisible variation selector, U+FE0F');
    expect(nameProblem(`Acme${cp(0xfe00)}`)).toContain('U+FE00');
    expect(nameProblem(`A${cp(0xe0100)}cme`)).toContain('U+E0100');
    expect(nameProblem(`${VS16}Acme`)).toContain('at the start');
    expect(nameProblem(`Acme ❤${VS16} Care`)).toBeNull();
    expect(nameProblem(`Sun ☀${cp(0xfe0e)} Power`)).toBeNull();
    expect(nameProblem(`Acme ❤${cp(0xfe00)}`)).toContain('U+FE00');
    expect(nameProblem(`Acme ❤${VS16}${VS16}`)).toContain('U+FE0F');
  });

  it(`allows at most ${MAX_MARKS_IN_A_ROW} combining marks in a row`, () => {
    const all = [0x301, 0x302, 0x303, 0x304, 0x306, 0x307];
    const marks = (count: number) => cp(...all.slice(0, count));
    expect(nameProblem(`Ze${marks(4)}n`)).toBeNull();
    expect(nameProblem(`Ze${marks(5)}n`)).toContain('more than 4 combining marks in a row');
    expect(nameProblem(`Ze${marks(5)}n`)).toContain('U+0306');
    expect(nameProblem(`e${marks(4)}e${marks(4)}`)).toBeNull();
  });

  it('allows at most two tatweels in a row', () => {
    const tatweel = cp(0x640);
    expect(nameProblem(`مح${tatweel}مد`)).toBeNull();
    expect(nameProblem(`مح${tatweel}${tatweel}مد`)).toBeNull();
    const problem = nameProblem(`مح${tatweel.repeat(3)}مد`);
    expect(problem).toContain('more than 2 stretching strokes (tatweel) in a row');
    expect(problem).toContain('U+0640');
    expect(printableName(`مح${tatweel.repeat(40)}مد`)).toBe(false);
    // A vowel sign on each stroke does not start the count again.
    const fatha = cp(0x64e);
    expect(nameProblem(`مح${`${tatweel}${fatha}`.repeat(2)}مد`)).toBeNull();
    expect(nameProblem(`مح${`${tatweel}${fatha}`.repeat(3)}مد`)).toContain('tatweel');
    expect(printableName(`مح${`${tatweel}${fatha}${cp(0x651)}`.repeat(30)}مد`)).toBe(false);
    // Two here and two there are each a run of their own.
    expect(nameProblem(`م${tatweel}${tatweel}ح${tatweel}${tatweel}مد`)).toBeNull();
  });
});

describe('how names are stored', () => {
  it('keeps one form of every character', () => {
    expect(normalName(`  ${cp(0xff21, 0xff43, 0xff4d, 0xff45)}   Trade${cp(0xfb01)}n  `)).toBe(
      'Acme Tradefin',
    );
    expect(normalName(`Cafe${cp(0x301)}`)).toBe('Café');
    expect(normalName('Café')).toBe('Café');
  });

  it('stores the names of a verification normalised, and checks the contact name too', () => {
    const DETAILS = {
      organisationName: `${cp(0xff21, 0xff43, 0xff4d, 0xff45)}  Traders Private Limited`,
      taxIdKind: 'pan',
      taxId: 'AANCC6406C',
      contactName: `${cp(0xff21)}sha   Rao`,
      contactEmail: 'asha@acme.example',
      contactPhone: '',
    };
    const parsed = sealVerificationSchema.parse(DETAILS);
    expect(parsed.organisationName).toBe('Acme Traders Private Limited');
    expect(parsed.contactName).toBe('Asha Rao');

    const issue = (input: Record<string, unknown>) => {
      const result = sealVerificationSchema.safeParse(input);
      return result.success ? null : result.error.issues[0];
    };
    for (const contactName of [
      `Asha${cp(0x1b)}[2J Rao`,
      `Asha${cp(0x202e)} Rao`,
      `Ash${cp(0x430)} Rao`,
    ]) {
      expect(issue({ ...DETAILS, contactName })?.path).toEqual(['contactName']);
    }
    expect(issue({ ...DETAILS, contactName: `Asha${cp(0x202e)} Rao` })?.message).toContain(
      'U+202E',
    );
    expect(issue({ ...DETAILS, organisationName: `A${cp(0x441)}me Limited` })?.message).toContain(
      NAME_RULE,
    );
    expect(issue(DETAILS)).toBeNull();
    // Too short is still said in its own words.
    expect(issue({ ...DETAILS, organisationName: ' ' })?.message).toBe(
      'Enter the registered name of the organisation',
    );
  });

  it('checks the length of a name in the form before it reads the name', () => {
    const DETAILS = {
      organisationName: 'Acme Traders Private Limited',
      taxIdKind: 'pan',
      taxId: 'AANCC6406C',
      contactName: 'Asha Rao',
      contactEmail: 'asha@acme.example',
      contactPhone: '',
    };
    const message = (input: Record<string, unknown>) => {
      const result = sealVerificationSchema.safeParse(input);
      return result.success ? null : result.error.issues[0]?.message;
    };
    // Far too long and full of things the rule would refuse: only the length is spoken of.
    for (const long of [
      'x'.repeat(161),
      cp(0x202e).repeat(200_000),
      `A${cp(0x441)}me `.repeat(50_000),
      `${cp(0x301)}`.repeat(500),
    ]) {
      expect(message({ ...DETAILS, organisationName: long })).toBe(
        'Keep this under 160 characters',
      );
    }
    expect(message({ ...DETAILS, contactName: 'x'.repeat(121) })).toBe(
      'Keep this under 120 characters',
    );
    // Padding with spaces is not length: the name is measured as it would be stored.
    expect(
      message({ ...DETAILS, organisationName: `  Acme${' '.repeat(400)}Traders  ` }),
    ).toBeNull();
    expect(message({ ...DETAILS, organisationName: 'x'.repeat(160) })).toBeNull();
    const started = performance.now();
    message({ ...DETAILS, organisationName: `टा${ZWNJ}`.repeat(1_000_000) });
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it('refuses a byte order mark in the form as the API does, though trimming would hide it', () => {
    const DETAILS = {
      organisationName: 'Acme Traders Private Limited',
      taxIdKind: 'pan',
      taxId: 'AANCC6406C',
      contactName: 'Asha Rao',
      contactEmail: 'asha@acme.example',
      contactPhone: '',
    };
    const BOM = cp(0xfeff);
    for (const [field, value] of [
      ['organisationName', `${BOM}Acme Traders Private Limited`],
      ['organisationName', `Acme Traders Private Limited${BOM}`],
      ['organisationName', `Acme${BOM} Traders`],
      ['contactName', `${BOM}Asha Rao`],
      ['contactName', `Asha Rao${BOM}`],
    ] as const) {
      const result = sealVerificationSchema.safeParse({ ...DETAILS, [field]: value });
      expect(result.success, value).toBe(false);
      expect(result.error?.issues[0]?.path).toEqual([field]);
      expect(result.error?.issues[0]?.message).toContain('U+FEFF');
    }
    expect(sentNameProblem(`${BOM}Acme`)).toContain('U+FEFF');
  });
});

describe('what an operator is shown', () => {
  it('spells out every word with a letter that is not a plain English one', () => {
    // A stored name with a letter of another alphabet, and one with a rare Latin letter.
    expect(mixedScriptWords(`State B${cp(0x430)}nk of India`)).toEqual([
      { word: `B${cp(0x430)}nk`, codePoints: `B U+0042, ${cp(0x430)} U+0430, n U+006E, k U+006B` },
    ]);
    expect(mixedScriptWords(cp(0x422, 0x410, 0x422, 0x410)).map((w) => w.codePoints)).toEqual([
      `${cp(0x422)} U+0422, ${cp(0x410)} U+0410, ${cp(0x422)} U+0422, ${cp(0x410)} U+0410`,
    ]);
    expect(mixedScriptWords(`P${cp(0x251)}ypal India`).map((w) => w.word)).toEqual([
      `P${cp(0x251)}ypal`,
    ]);
    expect(mixedScriptWords('Söhne GmbH').map((w) => w.word)).toEqual(['Söhne']);
    // A word that mixes English letters with ones of an Indian script or Arabic.
    expect(mixedScriptWords(`Wipr${cp(0x966)} Limited`)).toEqual([
      {
        word: `Wipr${cp(0x966)}`,
        codePoints: `W U+0057, i U+0069, p U+0070, r U+0072, ${cp(0x966)} U+0966`,
      },
    ]);
    expect(mixedScriptWords(`Re${cp(0x964)}iance`).map((w) => w.codePoints)).toEqual([
      `R U+0052, e U+0065, ${cp(0x964)} U+0964, i U+0069, a U+0061, n U+006E, c U+0063, e U+0065`,
    ]);
    // Plain English, Indian scripts, Urdu and a mix of them need no warning.
    for (const name of [
      'Acme Traders Private Limited 24x7',
      'आचार्य ट्रेडर्स',
      'കേരള ട്രേഡേഴ്സ്',
      'اردو ٹریڈرز',
      `م${cp(0x64e)}ن`,
      'Tata टाटा Motors',
    ]) {
      expect(mixedScriptWords(name), name).toEqual([]);
    }
  });

  it('takes out of terminal text everything that could drive the terminal', () => {
    const ESC = cp(0x1b);
    expect(forTerminal(`Acme${ESC}[2J${ESC}[1;1H Ltd`)).toBe('Acme[2J[1;1H Ltd');
    expect(forTerminal(`line one\r\nline two${cp(0x7, 0x8)}`)).toBe('line oneline two');
    expect(forTerminal(`Acme${cp(0x202e)}dtl${cp(0x2066)} x${cp(0x200b)}`)).toBe('Acmedtl x');
    expect(forTerminal(`${cp(0x9b)}31mred`)).toBe('31mred');
    expect(forTerminal('आचार्य ट्रेडर्स')).toBe('आचार्य ट्रेडर्स');
  });

  it('shows what is invisible but may be part of a name', () => {
    expect(forTerminal(`टा${ZWNJ}टा`)).toBe('टा<ZWNJ>टा');
    expect(forTerminal(`रक्${ZWJ}षा`)).toBe('रक्<ZWJ>षा');
    expect(forTerminal(`Acme${cp(0x3164)}Ltd`)).toBe('Acme<U+3164>Ltd');
    expect(forTerminal(`Acme${cp(0x2800)}${cp(0xfffc)}`)).toBe('Acme<U+2800><U+FFFC>');
    expect(forTerminal(`Acme${cp(0xfe0f)}${cp(0xe0100)}`)).toBe('Acme<U+FE0F><U+E0100>');
    expect(forTerminal(`A${cp(0x1d159)}`)).toBe('A<U+1D159>');
  });
});
