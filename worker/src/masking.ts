/**
 * What the worker takes out of a message before anyone sees it. It does not try to know every way a
 * secret can be written. It reads one format, JSON, by its fields; of anything else it only asks whether
 * the text mentions a sensitive word (`password`, `token`, `email`), and one that does is not shown at all:
 *
 * - JSON, whole: the value of a sensitive field is masked, with everything inside it. A string that mentions a
 *   sensitive word is not shown. When that string is as short as a name, what is beside it is masked too: it
 *   may be its value (`{"name":"password","value":"…"}`, a table and its header).
 * - Any other text (a form, XML, YAML, a log line, JSON that is cut): shown when it mentions no sensitive
 *   word, as it is or once its escapes are read.
 * - Some words are sensitive as a name and ordinary as a value (`card`, `pass`, `license`): those count in the
 *   name of a field, and in a text only where they name what follows (`pass=…`).
 * - In both, what looks like a credential or personal data by its form (a token, an email, a card, a long random value).
 *
 * It is best effort: a name that is not in the list goes through, and so does a person's name or a street address.
 *
 * JSON is not written again: only the pieces masked are replaced, so numbers, spacing and repeated fields
 * stay as they were sent. Every step takes time in proportion to the text, whatever it holds, and the
 * whole has a deadline: past it there is no masked text at all (MaskTimeout), never the original one.
 */
export interface Masked {
  value: string;
  /** How many parts were masked. */
  masked: number;
  /** The whole text mentions a sensitive word outside JSON: `value` only says so. */
  hidden: boolean;
}

/** The deadline passed: the text must not be shown. */
export class MaskTimeout extends Error {
  constructor() {
    super("the text was not masked in time");
    this.name = "MaskTimeout";
  }
}

/** The longest one message is worked on. */
export const MASK_MS = 200;
/** How many JSON documents inside JSON strings are read, one within the other. */
export const MAX_NESTING = 3;
/** Content without spaces that is longer than this and looks encoded is not shown. */
export const ENCODED_MIN = 64;
/** How many times escapes inside escapes are read; a text with more is not shown. */
const MAX_ESCAPES = 3;
/** A string that mentions a sensitive word and has at most so many words may be the name of what is beside it. */
const NAME_WORDS = 6;

const words = (...lines: string[]) => lines.flatMap((line) => line.split(" "));

/** Words that say that a value is a credential or personal data, wherever they are; those joined by `+` must follow each other. */
const ANYWHERE = words(
  "password passwd pwd passphrase passcode secret token jwt authorization cookie csrf otp credential auth pin signature session clave contrasena senha",
  "apikey api+key private+key access+key account+key",
  "email mail phone telephone mobile correo telefono telefone celular ssn dni cuit cuil cpf",
  "pan cvv cvc iban card+number credit+card tarjeta cartao",
);
/** Words that say it as the name of a field, and are ordinary ones elsewhere: `payment_method: card`, `result: pass`. */
const AS_NAME = words(
  // Credentials.
  "pswd pw pass passkey bearer cred sig hmac salt sas",
  "encryption+key signing+key master+key shared+key ssh+key connection+string conn+string conn+str dsn",
  "totp mfa 2fa verification+code security+code recovery+code backup+code access+code activation+code codigo+verificacion codigo+de+verificacion codigo+seguridad codigo+de+seguridad",
  // People.
  "cnpj curp tax+id tax+number passport pasaporte passaporte license licence licencia dob birth birthday birthdate nacimiento nascimento",
  "passport+id pasaporte+id passaporte+id license+id licence+id licencia+id",
  // Cards and accounts.
  "card debit+card cbu cvu clabe account+number account+no acct+number bank+account routing+number sort+code numero+cuenta numero+de+cuenta",
);
/** What comes after one of those when the field is about something else: `card_id`, `license_plate`. */
const ORDINARY_AFTER: ReadonlySet<string> = new Set(words("id count total rate plate type kind brand network status state country city place method enabled required"));
/** The ones that count inside a longer word too: `accesstoken`, `dbpassword1`. */
const INSIDE = /password|passwd|passphrase|secret|token|credential|apikey|accesskey|privatekey|email|contrasena/;
/** The same, in the name of a field; and `dbpass`, `smtppass`, but for the ordinary words that end so. */
const INSIDE_NAME = /pwd|pswd/;
const PASS = /.pass$/;
const ORDINARY_PASS: ReadonlySet<string> = new Set(words("bypass compass encompass gyrocompass outpass overpass surpass trespass underpass"));

/** `customerEmail`, `APIKey` and `x-api-keys` as lowercase words, singular. */
export function wordsOf(name: string): string[] {
  return name
    .replace(/([a-z\d])([A-Z])/g, "$1 $2")
    .replace(/([A-Z])([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z\d]+/)
    .filter(Boolean)
    .map((word) => (word.length > 3 && word.endsWith("s") && !word.endsWith("ss") ? word.slice(0, -1) : word));
}

/** Letters without their accents and in their plain form (`ｐ` is `p`), without what takes no room. */
const plainLetters = (text: string): string => (/[\u0080-\uffff]/.test(text) ? text.normalize("NFKD").replace(/[\p{M}\u00ad\u200b-\u200f\u2060\ufeff]/gu, "") : text);

/** Which words are sensitive: the first one that is found, as the lists write it. `tick` is called as it goes. */
export interface SensitiveWords {
  /** In the name of a field. */
  inName(name: string, tick?: () => void): string | undefined;
  /** In a value, or in any text. */
  inText(text: string, tick?: () => void): string | undefined;
  /** In a text, as the name of what follows: `pass=…`, `<pass>…`. */
  asName(text: string, tick?: () => void): string | undefined;
}

/** What may be a name in a text. */
const NAME_RUN = /[A-Za-z\d_.-]+/g;
/** What follows one that names a value: its quotes and brackets, escaped or not, and `=`, `:` or an arrow. */
const NAMES = /[\\"'\])]{0,16}[ \t]{0,64}(?:[=:]|->)/y;
/** What follows an option of a command that takes a value: `--pass …`. */
const OPTION = /[ \t]{1,64}(?!--)[^ \t\r\n]/y;
/** What is between `name` and a name it gives, in a tag: `<field name="pass">`. */
const NAMED = /^[ \t]{0,3}=[ \t]{0,3}\\{0,7}["']$/;
const NAMING: ReadonlySet<string> = new Set(["name", "key", "field"]);
/** How far back that tag may start. */
const TAG_BEFORE = 200;
/** The longest name that is looked at; of a longer one, its end. */
const NAME_MAX = 100;
/** How far back a name of several words starts: `numero de cuenta:`. */
const NAME_BEFORE = 32;

/** The worker's lists and the installation's (`SQS_CONSOLE_MASK_FIELDS`), whose words count anywhere. */
export function sensitiveWords(more: readonly string[] = []): SensitiveWords {
  const anywhere = new Set([...ANYWHERE, ...more.map((name) => wordsOf(plainLetters(name)).join("+")).filter(Boolean)]);
  const joined = (entries: Iterable<string>) => [...entries].map((entry) => entry.replaceAll("+", ""));
  const asName = new Set([...AS_NAME, ...joined(AS_NAME), ...joined(anywhere)]);
  const longest = (entries: Iterable<string>) => Math.max(...[...entries].map((entry) => entry.split("+").length));
  const [longestAnywhere, longestAsName] = [longest(anywhere), longest(asName)];

  /** The entry that ends at the last of `last`. */
  const ending = (entries: ReadonlySet<string>, last: readonly string[]): string | undefined => {
    for (let from = 0; from < last.length; from += 1) {
      const entry = last.slice(from).join("+");
      if (entries.has(entry)) return entry.replaceAll("+", " ");
    }
    return undefined;
  };
  const inText: SensitiveWords["inText"] = (text, tick) => {
    const run = /[A-Za-z\d]+/g;
    const plain = plainLetters(text);
    /** The words just before, as many as the longest entry needs. */
    let last: string[] = [];
    for (let match = run.exec(plain); match; match = run.exec(plain)) {
      tick?.();
      for (const word of wordsOf(match[0])) {
        const inside = INSIDE.exec(word);
        if (inside) return inside[0];
        last = [...last.slice(1 - longestAnywhere), word];
        const found = ending(anywhere, last);
        if (found) return found;
      }
    }
    return undefined;
  };
  /** The words that count in a name only. */
  const newer = (name: readonly string[]): string | undefined => {
    for (let index = 0; index < name.length; index += 1) {
      const word = name[index]!;
      const inside = INSIDE_NAME.exec(word);
      if (inside) return inside[0];
      if (ORDINARY_AFTER.has(name[index + 1] ?? "")) continue;
      // `pass1` is `pass`.
      const bare = word.replace(/\d{1,4}$/, "");
      if (PASS.test(bare) && !ORDINARY_PASS.has(bare)) return "pass";
      const found = ending(asName, [...name.slice(Math.max(0, index + 1 - longestAsName), index), bare]) ?? ending(asName, name.slice(Math.max(0, index + 1 - longestAsName), index + 1));
      if (found) return found;
    }
    return undefined;
  };
  return {
    inText,
    inName: (name, tick) => inText(name, tick) ?? newer(wordsOf(plainLetters(name))),
    asName(text, tick) {
      const plain = plainLetters(text);
      const follows = (what: RegExp, at: number) => ((what.lastIndex = at), what.test(plain));
      const opensTag = (at: number) => plain[at - 1] === "<" || (plain[at - 1] === "/" && plain[at - 2] === "<");
      /** `<field name="` is what ends at `at`, after the run `before`. */
      const isNamed = (before: { run: string; end: number }, at: number): boolean => {
        if (at - before.end > 16 || !NAMING.has(before.run.toLowerCase()) || !NAMED.test(plain.slice(before.end, at))) return false;
        const tag = plain.slice(Math.max(0, at - TAG_BEFORE), at);
        return tag.lastIndexOf("<") > tag.lastIndexOf(">");
      };
      let last = { run: "", start: 0, end: 0 };
      for (const { 0: run, index } of plain.matchAll(NAME_RUN)) {
        tick?.();
        const before = last;
        last = { run, start: index, end: index + run.length };
        const names =
          follows(NAMES, last.end) ||
          // The run has the arrow's dash: `pass->`.
          (run.endsWith("-") && plain[last.end] === ">") ||
          (/^--?[A-Za-z]/.test(run) && follows(OPTION, last.end)) ||
          // `<pass>`, `</pass>` and `<db:pass>`.
          opensTag(index) ||
          (plain[index - 1] === ":" && before.end === index - 1 && opensTag(before.start)) ||
          isNamed(before, index);
        if (!names) continue;
        const own = wordsOf(run.slice(-NAME_MAX));
        // What is before it on its line may be the start of the same name: it counts when it ends in it.
        const line = /[\w \t]*$/.exec(plain.slice(Math.max(0, index - NAME_BEFORE), index))![0];
        const found = newer(own) ?? ending(asName, [...wordsOf(line), ...own].slice(-longestAsName));
        if (found) return found;
      }
      return undefined;
    },
  };
}

const ESCAPE = /%[\da-f]{2}|&(?:#\d|#x[\da-f]|[a-z]{2,8};)|\\(?:u[\da-f]{4}|x[\da-f]{2})/i;
const character = (code: number): string => (code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : " ");

/** What is read of an entity by name; any other is a space. */
const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

/** A text with its URL, XML and string escapes read, once. */
const unescaped = (text: string): string =>
  text
    .replace(/(?:%[\da-f]{2})+/gi, (run) => Buffer.from(run.replaceAll("%", ""), "hex").toString("utf8"))
    .replace(/&#x([\da-f]{1,6});?/gi, (_all, hex: string) => character(parseInt(hex, 16)))
    .replace(/&#(\d{1,7});?/g, (_all, digits: string) => character(Number(digits)))
    .replace(/&([a-z]{2,8});/gi, (_all, name: string) => ENTITIES[name.toLowerCase()] ?? " ")
    .replace(/\\(?:u([\da-f]{4})|x([\da-f]{2}))/gi, (_all, four: string | undefined, two: string | undefined) => character(parseInt((four ?? two)!, 16)));

const bytesLabel = (text: string) => `[encoded, ${Buffer.byteLength(text, "utf8").toLocaleString("en-US")} bytes]`;

/** 15 or 16 digits as cards write them; the checksum tells them from an id. */
const CARD = /(?<!\d)[2-6]\d{3}(?:[ .-]?\d{4}[ .-]?\d{4}[ .-]?\d{4}|[ .-]?\d{6}[ .-]?\d{5})(?!\d)/g;

function luhn(text: string): boolean {
  let sum = 0;
  let double = false;
  for (let index = text.length - 1; index >= 0; index -= 1) {
    const digit = text.charCodeAt(index) - 48;
    if (digit < 0 || digit > 9) continue;
    sum += double ? (digit > 4 ? digit * 2 - 9 : digit * 2) : digit;
    double = !double;
  }
  return sum % 10 === 0;
}

/** A card as a JSON number, however it is written: `4111111111111111.0`. */
function isCardNumber(raw: string): boolean {
  const digits = String(Number(raw));
  return /^[2-6]\d{14,15}$/.test(digits) && luhn(digits);
}

/** A run of letters, digits and what base64, hexadecimal and paths are written with. */
const RUN = /[A-Za-z0-9+/_-]+={0,2}/g;
const UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

/** Whether a run is content in another form (base64, hexadecimal, compressed), or one endless word: not a path nor a name in words. */
function looksEncoded(run: string): boolean {
  if (run.length <= ENCODED_MIN) return false;
  if (!/[/_-]/.test(run)) return true;
  return /[a-z]/.test(run) && /[A-Z]/.test(run) && /[\d+]/.test(run);
}

/** Whether a shorter run looks random: 32 letters and digits together, or a mix that no name in words has. */
function looksRandom(run: string): boolean {
  if (run.length < 32 || UUID.test(run)) return false;
  return run.split(/[+/=_-]+/).some((part) => (part.length >= 32 && /\d/.test(part) && /[A-Za-z]/.test(part)) || (part.length >= 16 && (part.match(/\d/g) ?? []).length >= 3 && /[a-z]/.test(part) && /[A-Z]/.test(part)));
}

/** What an address is written with, in any alphabet; `%` because it may be URL-encoded. */
const isLocal = (code: number) => code > 127 || code === 37 || (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 46 || code === 95 || code === 43 || code === 45;
const isDomain = (code: number) => code > 127 || (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 46 || code === 45;

class Masker {
  masked = 0;

  constructor(
    private readonly sensitive: SensitiveWords,
    private readonly until: number,
    private readonly now: () => number,
  ) {}

  private steps = 0;
  /** Called from every loop: looks at the clock once every so many steps. */
  private tick(): void {
    this.steps += 1;
    if ((this.steps & 511) === 0) this.checkTime();
  }

  private checkTime(): void {
    if (this.now() > this.until) throw new MaskTimeout();
  }

  private mark(label: string): string {
    this.masked += 1;
    return label;
  }

  /**
   * What gives a value away by its form, in a text that mentions no sensitive word. Each step is one pass that
   * never looks at a character more than a fixed number of times.
   */
  forms(text: string): string {
    if (text.length < 6) return text;
    this.checkTime();
    let value = this.urls(text);
    value = value.replace(/\b(Bearer|Basic)(\s+)([\w.~+/=-]{8,})/gi, (_all, scheme: string, space: string) => `${scheme}${space}${this.mark("[masked token]")}`);
    this.checkTime();
    value = this.jwts(value);
    value = value.replace(/\b(?:(?:sk|rk|pk|rt|at|gh[opsur]|whsec|npm)_\w{10,}|github_pat_\w{10,}|glpat-[\w-]{10,}|sk-[\w-]{16,}|xox[abeprs]-[\w-]{10,}|A[KS]IA[A-Z\d]{12,}|AIza[\w-]{20,})/g, () => this.mark("[masked token]"));
    this.checkTime();
    value = this.emails(value);
    this.checkTime();
    value = value.replace(RUN, (run) => (looksEncoded(run) ? this.mark(bytesLabel(run)) : looksRandom(run) ? this.mark("[masked token]") : run));
    this.checkTime();
    return value.replace(CARD, (digits) => (luhn(digits) ? this.mark("[masked card]") : digits));
  }

  /** The credentials of an address: `postgres://user:password@host`. */
  private urls(text: string): string {
    let out = "";
    let from = 0;
    for (;;) {
      const at = text.indexOf("://", from);
      if (at < 0) return out + text.slice(from);
      this.tick();
      const start = at + 3;
      let end = start;
      let colon = -1;
      let last = -1;
      for (; end < text.length; end += 1) {
        const code = text.charCodeAt(end);
        // A space, a quote, <, >, / : the end of the authority.
        if (code <= 32 || code === 34 || code === 39 || code === 60 || code === 62 || code === 47) break;
        if (code === 58 && colon < 0) colon = end;
        if (code === 64) last = end;
      }
      out += text.slice(from, start);
      // A long name with no password is a token.
      if (last > 0 && ((colon > 0 && colon < last) || last - start >= 16)) {
        out += this.mark("[masked]");
        from = last;
      } else from = start;
      // The authority was read: go on after it.
      out += text.slice(from, end);
      from = end;
    }
  }

  /** `eyJ…` and what follows its dots. */
  private jwts(text: string): string {
    if (!text.includes("eyJ")) return text;
    return text.replace(/[\w.-]+/g, (run) => {
      this.tick();
      const start = /(?:^|[.-])eyJ/.exec(run);
      if (!start) return run;
      const begin = start.index + start[0].length - 3;
      const dot = run.indexOf(".", begin);
      return dot - begin >= 8 && dot < run.length - 1 ? run.slice(0, begin) + this.mark("[masked token]") : run;
    });
  }

  /** `someone@example.com`, `someone%40example.com`, and one cut at the end of the text. */
  private emails(text: string): string {
    if (!text.includes("@") && !text.includes("%40")) return text;
    let out = "";
    let from = 0;
    /** Nobody looks again before the last sign. */
    let floor = 0;
    const sign = /@|%40/g;
    for (let match = sign.exec(text); match; match = sign.exec(text)) {
      this.tick();
      let start = match.index;
      while (start > floor && isLocal(text.charCodeAt(start - 1))) start -= 1;
      floor = sign.lastIndex;
      if (start === match.index) continue;
      let end = sign.lastIndex;
      while (end < text.length && isDomain(text.charCodeAt(end))) end += 1;
      const domain = text.slice(sign.lastIndex, end);
      if (!/^[a-z\d\u0080-\uffff-]+(?:\.[a-z\d\u0080-\uffff-]+)+\.?$/i.test(domain) && end < text.length) continue;
      out += text.slice(from, start) + this.mark("[masked email]");
      from = floor = end;
      sign.lastIndex = end;
    }
    return out + text.slice(from);
  }

  /** The sensitive word a text mentions, as it is or once its escapes are read. */
  private mention(text: string, how: keyof SensitiveWords): string | undefined {
    let read = text;
    for (let round = 0; ; round += 1) {
      const word = this.sensitive[how](read, () => this.tick());
      if (word) return word;
      this.checkTime();
      if (!ESCAPE.test(read)) return undefined;
      if (round === MAX_ESCAPES) return "escaped text";
      const next = unescaped(read);
      if (next === read) return undefined;
      read = next;
    }
  }

  /** The JSON document a text is, or undefined. */
  private isDocument(text: string): boolean {
    if (!/^\s*[{[]/.test(text)) return false;
    try {
      JSON.parse(text);
      return true;
    } catch {
      // Too deep for the parser counts as not being one.
      return false;
    }
  }

  /** What a whole body or value shows, `level` JSON strings deep. */
  whole(text: string, level: number): { value: string; hidden: boolean } {
    this.checkTime();
    if (this.isDocument(text)) return { value: this.json(text, level), hidden: false };
    const word = this.mention(text, "inText") ?? this.mention(text, "asName");
    return word ? { value: this.mark(`[not shown: mentions ${word}]`), hidden: true } : { value: this.forms(text), hidden: false };
  }

  /**
   * A JSON document, known to be whole. It is read twice: a value may come before the string that tells what
   * it is. Lists, not a recursion: a document of brackets alone is a valid message.
   */
  private json(text: string, level: number): string {
    /** For each object or array: the one it is in, whether it is an array, and whether everything in it, or every array in it, is masked. */
    const parents: number[] = [];
    const arrays: boolean[] = [];
    const hide: boolean[] = [];
    const hideArrays: boolean[] = [];
    /** For each field name and value: where it is, and what it is in (a name: -1). */
    const starts: number[] = [];
    const ends: number[] = [];
    const holders: number[] = [];
    const named: boolean[] = [];
    const mentions: Array<string | undefined> = [];
    const add = (start: number, end: number, holder: number, isNamed: boolean, mention?: string) => {
      starts.push(start);
      ends.push(end);
      holders.push(holder);
      named.push(isNamed);
      mentions.push(mention);
    };

    let current = -1;
    /** The value that comes next is a sensitive field's. */
    let pending = false;
    const colon = /\s*:/y;
    const bare = /[^\s,\]}]+/y;
    for (let at = 0; at < text.length; ) {
      this.tick();
      const char = text[at]!;
      if (char === "{" || char === "[") {
        parents.push(current);
        arrays.push(char === "[");
        hide.push(pending);
        hideArrays.push(false);
        current = parents.length - 1;
        pending = false;
        at += 1;
      } else if (char === "}" || char === "]") {
        current = parents[current]!;
        at += 1;
      } else if (char === '"') {
        const end = this.stringEnd(text, at + 1);
        colon.lastIndex = end + 1;
        const content = JSON.parse(text.slice(at, end + 1)) as string;
        if (!arrays[current] && colon.test(text)) {
          pending = this.mention(content, "inName") !== undefined;
          add(at, end + 1, -1, false);
          at = colon.lastIndex;
          continue;
        }
        const read = !pending && !/^\s*[{[]/.test(content);
        const mention = read ? this.mention(content, "inText") : undefined;
        add(at, end + 1, current, pending, mention ?? (read ? this.mention(content, "asName") : undefined));
        if (mention && content.length <= 200 && content.trim().split(/\s+/).length <= NAME_WORDS) {
          hide[current] = true;
          const parent = parents[current]!;
          // `["password","…"]` in an array is a row, or the header of the rows; in an object, the header of another array.
          if (arrays[current] && parent >= 0) (arrays[parent] ? hide : hideArrays)[parent] = true;
        }
        pending = false;
        at = end + 1;
      } else if (/[\s,]/.test(char)) {
        at += 1;
      } else {
        bare.lastIndex = at;
        const end = at + bare.exec(text)![0].length;
        add(at, end, current, pending);
        pending = false;
        at = end;
      }
    }
    // One is always after the one it is in.
    for (let index = 0; index < parents.length; index += 1) {
      const parent = parents[index]!;
      if (parent >= 0 && (hide[parent] || (arrays[index] && hideArrays[parent]))) hide[index] = true;
    }

    const out: string[] = [];
    let kept = 0;
    for (let index = 0; index < starts.length; index += 1) {
      this.tick();
      const holder = holders[index]!;
      const raw = text.slice(starts[index], ends[index]);
      const shown = holder < 0 ? this.name(raw) : this.value(raw, named[index]! || hide[holder]!, mentions[index], level);
      if (shown === raw) continue;
      out.push(text.slice(kept, starts[index]), shown);
      kept = ends[index]!;
    }
    return out.join("") + text.slice(kept);
  }

  /** A field's name, as it was written unless its form gives something away. */
  private name(raw: string): string {
    const content = JSON.parse(raw) as string;
    const shown = this.forms(content);
    return shown === content ? raw : JSON.stringify(shown);
  }

  /** A value that is not an object or an array, as it was written when nothing of it is masked. */
  private value(raw: string, hidden: boolean, mention: string | undefined, level: number): string {
    // Neither says anything.
    if (raw === "null" || raw === '""') return raw;
    if (hidden) return JSON.stringify(this.mark("[masked]"));
    if (mention) return JSON.stringify(this.mark(`[not shown: mentions ${mention}]`));
    if (raw[0] !== '"') return isCardNumber(raw) ? JSON.stringify(this.mark("[masked card]")) : raw;
    const content = JSON.parse(raw) as string;
    let shown: string;
    if (!/^\s*[{[]/.test(content)) shown = this.forms(content);
    else if (level < MAX_NESTING) shown = this.whole(content, level + 1).value;
    // Deeper than what is read.
    else shown = this.mark("[masked]");
    return shown === content ? raw : JSON.stringify(shown);
  }

  /** The index of the quote that ends a string. */
  private stringEnd(text: string, start: number): number {
    let end = text.indexOf('"', start);
    for (;;) {
      let slashes = 0;
      while (text.charCodeAt(end - 1 - slashes) === 92) slashes += 1;
      if (slashes % 2 === 0) return end;
      this.tick();
      end = text.indexOf('"', end + 1);
    }
  }
}

export interface MaskOptions {
  sensitive: SensitiveWords;
  /** When this work must be over, on `now`'s clock. */
  until: number;
  now?: () => number;
}

function run<T>({ sensitive, until, now = performance.now.bind(performance) }: MaskOptions, work: (masker: Masker) => T): { result: T; masked: number } {
  const masker = new Masker(sensitive, until, now);
  const result = work(masker);
  if (now() > until) throw new MaskTimeout();
  return { result, masked: masker.masked };
}

/** A body or a value with its sensitive parts masked, or MaskTimeout. */
export function maskText(text: string, options: MaskOptions): Masked {
  const { result, masked } = run(options, (masker) => masker.whole(text, 0));
  return { ...result, masked };
}

/** The name of a field: it may mention a sensitive word, and only what its form gives away is masked. */
export function maskName(text: string, options: MaskOptions): Masked {
  const { result, masked } = run(options, (masker) => masker.forms(text));
  return { value: result, masked, hidden: false };
}
