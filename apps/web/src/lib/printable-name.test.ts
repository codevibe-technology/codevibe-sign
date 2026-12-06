import { describe, expect, it } from 'vitest';
import {
  forTerminal,
  MAX_MARKS_IN_A_ROW,
  mixedScriptWords,
  nameProblem,
  normalName,
  printableName,
} from './printable-name';
import { sealVerificationSchema } from './seal-service';

const ZWJ = '‍';
const ZWNJ = '‌';

describe('a name that is printed for others to read', () => {
  it('takes plain names in any script', () => {
    for (const name of [
      'Acme Traders Private Limited',
      "O'Brien & Söhne GmbH (India) Pvt. Ltd.",
      'आचार्य ट्रेडर्स प्राइवेट लिमिटेड',
      'কলকাতা ট্রেডার্স',
      'കേരള ട്രേഡേഴ്സ്',
      '한국 주식회사',
      'Ελληνική Εταιρεία',
      'Компания Ромашка',
      'Acme Ελλάς', // two alphabets, each word in one
      'Tiếng Việt Co', // two marks on a letter once decomposed
    ]) {
      expect(nameProblem(name), name).toBeNull();
    }
  });

  it('takes joiners inside words of the scripts that write with them', () => {
    for (const name of [
      `श्री रक्${ZWJ}षा ट्रेडर्स`,
      `हर्${ZWNJ}ष एंटरप्राइज़ेज़`,
      `കേരള സോഫ്റ്റ്${ZWNJ}വെയർ`,
      `നന്${ZWJ}മ ട്രേഡേഴ്സ്`,
    ]) {
      expect(printableName(name), name).toBe(true);
    }
  });

  it('takes a joiner after a virama at the end of a word: chillu and khanda ta', () => {
    // Malayalam chillu letters as they were written before they had their own characters.
    expect(printableName(`അവന്${ZWJ}`)).toBe(true);
    expect(printableName(`അവന്${ZWJ} ട്രേഡേഴ്സ്`)).toBe(true);
    expect(printableName(`കേരള വാര്${ZWJ} പ്രസ്`)).toBe(true);
    // Bengali khanda ta: ta, hasanta, joiner.
    expect(printableName(`সত্${ZWJ}`)).toBe(true);
    expect(printableName(`উত্${ZWJ} সব`)).toBe(true);
    // Not a non-joiner there, not without the virama, and not at the start.
    expect(printableName(`അവന്${ZWNJ}`)).toBe(false);
    expect(printableName(`അവന${ZWJ}`)).toBe(false);
    expect(printableName(`അവന${ZWJ} ട്രേഡേഴ്സ്`)).toBe(false);
    expect(printableName(`${ZWJ}അവന്`)).toBe(false);
    // A virama of a script that does not write with joiners does not open the door.
    expect(printableName(`Acme्${ZWJ}`)).toBe(false);
  });

  it('judges a mark that has no script of its own by the letter it sits on', () => {
    // Urdu and Persian: a non-joiner after a letter that carries a vowel sign or a shadda.
    expect(printableName(`مَ${ZWNJ}ن`)).toBe(true); // meem, fatha (Inherited), ZWNJ, noon
    expect(printableName(`مّ${ZWNJ}ن`)).toBe(true); // shadda
    expect(printableName(`می${ZWNJ}خواهم`)).toBe(true);
    // And a mark right after the joiner belongs to the letter before it.
    expect(printableName(`م${ZWNJ}َن`)).toBe(true);
    // The same marks on a Latin letter do not make it Arabic.
    expect(printableName(`aَ${ZWNJ}b`)).toBe(false);
    expect(printableName(`á${ZWJ}b`)).toBe(false);
  });

  it('refuses a joiner anywhere else, and names it', () => {
    for (const [why, name] of [
      ['between Latin letters', `Ac${ZWJ}me Limited`],
      ['at the start', `${ZWJ}रक्षा ट्रेडर्स`],
      ['at the end without a virama', `रक्षा ट्रेडर्स${ZWJ}`],
      ['after a space', `रक्षा ${ZWNJ}ट्रेडर्स`],
      ['doubled', `रक्${ZWJ}${ZWJ}षा`],
      ['between two scripts', `रक्${ZWJ}കേരള`],
      ['beside a digit', `रक्षा${ZWJ}9`],
      ['in Cyrillic', `Ак${ZWJ}ме`],
    ] as const) {
      expect(nameProblem(name), why).toMatch(/U\+200[CD]/);
    }
    expect(nameProblem(`Ac${ZWJ}me Limited`)).toBe(
      'The name holds an invisible joining character outside a word that is written with one, U+200D, after "Ac". Remove it and type the name as plain text.',
    );
  });

  it('names the character it refuses and where it is', () => {
    expect(nameProblem('Acme‮dtl knaB')).toBe(
      'The name holds an invisible or control character, U+202E, after "Acme". Remove it and type the name as plain text.',
    );
    expect(nameProblem('​Acme')).toContain('U+200B, at the start');
    expect(nameProblem('AcmeㅤLimited')).toContain('a character that draws nothing, U+3164');
    expect(nameProblem('Acme\u0007')).toContain('U+0007');
    // The place is given without the invisible characters before it.
    expect(nameProblem('Ac​me​')).toContain('U+200B, after "Ac"');
  });

  it('refuses private use, unassigned and lone surrogate code points', () => {
    expect(nameProblem('Acme  Limited')).toContain('U+E000');
    expect(nameProblem('Acme \u{F0000}')).toContain('U+F0000');
    expect(nameProblem('Acme ͸')).toContain('U+0378'); // unassigned
    expect(nameProblem('Acme \u{E0080}')).toContain('U+E0080'); // unassigned, in the tag block
    expect(nameProblem('Acme \uD800 Limited')).toContain('U+D800');
    expect(nameProblem('Acme \uDFFF')).toContain('U+DFFF');
  });

  it('refuses a variation selector unless it follows an emoji', () => {
    expect(nameProblem('Acme️ Limited')).toContain('an invisible variation selector, U+FE0F');
    expect(nameProblem('Acme︀')).toContain('U+FE00');
    expect(nameProblem('A\u{E0100}cme')).toContain('U+E0100');
    expect(nameProblem('ᠠ᠋')).toContain('U+180B');
    expect(nameProblem('️Acme')).toContain('at the start');
    // Text and emoji presentation of a pictograph are an emoji sequence.
    expect(nameProblem('Acme ❤️ Care')).toBeNull();
    expect(nameProblem('Sun ☀︎ Power')).toBeNull();
    // Another selector on an emoji is not.
    expect(nameProblem('Acme ❤︀')).toContain('U+FE00');
    expect(nameProblem('Acme ❤️️')).toContain('U+FE0F');
  });

  it(`allows at most ${MAX_MARKS_IN_A_ROW} combining marks in a row`, () => {
    const marks = (count: number) => '́̂̃̄̆̇'.slice(0, count);
    expect(nameProblem(`Ze${marks(4)}n`)).toBeNull();
    expect(nameProblem(`Ze${marks(5)}n`)).toContain('more than 4 combining marks in a row');
    expect(nameProblem(`Ze${marks(5)}n`)).toContain('U+0306');
    // A joiner between marks does not start the count again.
    expect(nameProblem(`क्ँं${ZWJ}ः़॑`)).toContain('combining marks');
    // Each letter starts its own run.
    expect(nameProblem(`e${marks(4)}e${marks(4)}`)).toBeNull();
  });

  it('refuses a word that mixes Latin with Cyrillic or Greek', () => {
    // "Acme" with a Cyrillic es, "Bank" with a Greek alpha.
    expect(nameProblem('Aсme Limited')).toBe(
      'The word "Aсme" mixes Latin letters with Cyrillic ones (A U+0041, с U+0441, m U+006D, e U+0065). Type the whole word in one alphabet.',
    );
    expect(nameProblem('Bαnk of India')).toContain('mixes Latin letters with Greek ones');
    expect(nameProblem('State Bаnk')).toContain('а U+0430');
    expect(mixedScriptWords('Acme Ελλάς Ромашка')).toEqual([]);
    expect(mixedScriptWords('Pаypаl and Bαnk').map((m) => m.script)).toEqual(['Cyrillic', 'Greek']);
  });
});

describe('how names are stored', () => {
  it('keeps one form of every character', () => {
    // Full-width letters, a ligature and a composed letter in two forms.
    expect(normalName('  Ａｃｍｅ   Tradeﬁn  ')).toBe('Acme Tradefin');
    expect(normalName('Café')).toBe('Café');
    expect(normalName('Café')).toBe('Café');
  });

  it('stores the names of a verification normalised, and checks the contact name too', () => {
    const DETAILS = {
      organisationName: 'Ａｃｍｅ  Traders Private Limited',
      taxIdKind: 'pan',
      taxId: 'AANCC6406C',
      contactName: 'Ａsha   Rao',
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
    // A contact name is printed in the operator's terminal and in mail to the operator.
    for (const contactName of ['Asha\u001B[2J Rao', 'Asha‮ Rao', 'Ashа Rao']) {
      expect(issue({ ...DETAILS, contactName })?.path).toEqual(['contactName']);
    }
    // The message says which character.
    expect(issue({ ...DETAILS, contactName: 'Asha‮ Rao' })?.message).toContain('U+202E');
    expect(issue({ ...DETAILS, organisationName: 'Aсme Limited' })?.message).toContain('с U+0441');
    // A full-width name that is fine once normalised is taken, not refused.
    expect(issue(DETAILS)).toBeNull();
  });
});

describe('text for a terminal', () => {
  it('takes out everything that could drive the terminal', () => {
    expect(forTerminal('Acme\u001B[2J\u001B[1;1H Ltd')).toBe('Acme[2J[1;1H Ltd');
    expect(forTerminal('line one\r\nline two\u0007\u0008')).toBe('line oneline two');
    expect(forTerminal('Acme‮dtl⁦ x​')).toBe('Acmedtl x');
    expect(forTerminal('\u009B31mred')).toBe('31mred'); // the one-byte CSI
    expect(forTerminal('आचार्य ट्रेडर्स')).toBe('आचार्य ट्रेडर्स');
  });
});
