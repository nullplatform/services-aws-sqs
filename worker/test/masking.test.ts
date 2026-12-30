import { describe, expect, test } from "bun:test";
import { MASK_MS, MaskTimeout, maskName, maskText, sensitiveWords, wordsOf } from "../src/masking";

const sensitive = sensitiveWords();
const mask = (text: string, names = sensitive) => maskText(text, { sensitive: names, until: performance.now() + 5_000 });
const shown = (text: string) => mask(text).value;

// Not real: each has the form of the thing and nothing else.
const JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2lnbmF0dXJlLXBhcnQ";
const CARD = "4111111111111111";

/** The answer for a text that is not JSON and mentions `word`. */
const not = (word: string) => ({ value: `[not shown: mentions ${word}]`, masked: 1, hidden: true });

describe("sensitive words", () => {
  test("are found in a name of any style, and not inside an ordinary word", () => {
    expect(wordsOf("customerEmail")).toEqual(["customer", "email"]);
    expect(wordsOf("x-api-keys")).toEqual(["x", "api", "key"]);
    expect(wordsOf("APIKey")).toEqual(["api", "key"]);
    for (const name of ["password", "userPassword1", "DB_PASSWORD", "accesstoken", "accessTokens", "api_key", "Card Number", "pan", "dni", "CUIT", "cpf", "signature", "emails", "clave", "contraseña", "senha", "teléfono", "telefone", "tarjeta", "cartão", "ｐassword", "pass\u200bword"]) expect([name, sensitive.inName(name) !== undefined]).toEqual([name, true]);
    for (const name of ["orderId", "company", "expand", "pinned", "author", "phoneme", "cardinality", "keyboard", "assignee", "conclave"]) expect([name, sensitive.inName(name)]).toEqual([name, undefined]);
  });

  // Not real: a value of no form that gives it away, so that only the name can hide it.
  const HIDDEN = [
    "pass", "db_pass", "dbPass", "dbpass", "smtpPass", "smtppass", "userPass", "userpass", "PASS", "pass1", "pw", "db_pw", "pswd", "passkey", "bearer", "bearerValue", "cred", "creds", "awsCreds", "hmac", "hmacSha256", "salt", "sas", "sasUrl", "sig",
    "connectionString", "connection_string", "connectionstring", "ConnectionStrings", "conn_str", "dsn", "verification_code", "verificationCode", "securityCode", "recovery_codes", "mfa", "mfaCode", "totp", "2fa", "encryptionKey", "signing_key",
    "cbu", "cvu", "clabe", "cnpj", "curp", "passport", "passportNumber", "passport_id", "driver_license_id", "passports", "pasaporte", "dob", "birthDate", "birthdate", "date_of_birth", "birthday", "fechaNacimiento", "fecha_de_nacimiento", "license", "licence", "driverLicense", "licencia",
    "taxId", "tax_id", "taxid", "account_number", "accountNumber", "accountnumber", "bankAccount", "numero_de_cuenta", "routing_number", "routingNumber", "card", "cards", "cardLast4", "cardnumber", "card_holder", "cardExpiry", "card_token", "pass_hash", "birthDates", "licenseNumber",
  ];
  const ORDINARY = [
    "status", "order_id", "orderId", "passenger_count", "passengers", "account_id", "accountId", "account", "compass", "bypass", "trespass", "discard", "cardboard", "cardinal", "postcard", "scorecard", "wildcard", "class", "message", "address",
    "result", "basalt", "sacred", "credit", "incredible", "sash", "signal", "design", "connection", "connectionId", "string", "verification", "verified", "code", "zip_code", "country_code", "error_code", "tax", "taxes", "taxi", "number", "order_number", "date", "created_at",
    "card_id", "cardId", "cards_count", "card_type", "card_brand", "boarding_pass_id", "pass_rate", "license_plate", "license_type", "birth_country", "birthCity", "passport_country", "mfa_enabled", "bank_account_id",
    "routing", "routingKey", "key", "keys", "primary_key", "partitionKey", "passive", "passage", "compassion", "surpass", "type", "id", "sku", "quantity", "price", "currency",
  ];

  test("the usual names of credentials, of papers and of accounts are masked, and so is a text that has one", () => {
    for (const name of HIDDEN) {
      expect([name, shown(JSON.stringify({ [name]: "made-up", id: 7 }))]).toEqual([name, JSON.stringify({ [name]: "[masked]", id: 7 })]);
      expect([name, mask(`${name}=made-up`).hidden]).toEqual([name, true]);
    }
  });

  test("an ordinary value or text that has one of the newer words is shown, with what is beside it", () => {
    for (const text of [
      '{"event":"payment.captured","payment_method":"card","amount":1050,"order_id":"ORD-1"}',
      '{"check":"lint","result":"pass","duration_ms":30}',
      '{"product":"Birthday card","price":4.5,"sku":"BC-1"}',
      '{"type":"card.created","ids":["card","salt","license"],"n":1}',
      '{"ingredient":"salt","grams":5}',
      '["pass","fail"]',
      "health check pass in 30ms",
      "the card was declined by the bank, driver license on file",
      "pass",
    ]) expect([text, mask(text)]).toEqual([text, { value: text, masked: 0, hidden: false }]);
  });

  test("a text that uses one as the name of a value is not shown, and what is beside it is", () => {
    for (const text of ["user=bob&pass=hunter2", "db_pass: hunter2", "PASS = hunter2", "<user><pass>hunter2</pass></user>", '<param pass="hunter2"/>', "{'pass': 'hunter2'}", "user[pass]=hunter2", "user%5Bpass%5D%3Dhunter2", "connection string: hunter2", "numero de cuenta: hunter2", '{"db":{"pass":"hunter2', "INFO cbu=hunter2 ok"]) expect([text, mask(text).hidden]).toEqual([text, true]);
    expect(shown('{"log":"start pass=hunter2","id":7}')).toBe('{"log":"[not shown: mentions pass]","id":7}');
  });

  test("the same as logs, commands and XML write it: escaped, in columns, with an arrow, as an option, with a prefix or in an attribute", () => {
    for (const text of [
      String.raw`log {\"pass\":\"hunter2\"} end`,
      String.raw`log {\"user\":\"bob\", \"db_pass\" : \"hunter2\"} end`,
      String.raw`log {\\\"pass\\\":\\\"hunter2\\\"} end`,
      String.raw`log {\'pass\': \'hunter2\'} end`,
      `pass${" ".repeat(12)}: hunter2`,
      `db_pass${"\t".repeat(5)}= hunter2`,
      "pass -> hunter2", "pass->hunter2", "'pass' -> 'hunter2'", "'pass' => 'hunter2'",
      "mysql --pass hunter2 -h db", "mysql --db-pass 'hunter2'", "plink -pw hunter2 host", "tool --pass  -hunter2",
      "<db:pass>hunter2</db:pass>", "<db:pass type='x'>hunter2</db:pass>", "hunter2</db:pass>", "<soap:db_pass>hunter2",
      '<field name="pass">hunter2</field>', "<field type='x' name='db_pass'>hunter2</field>", '<add key = "pass" value="hunter2"/>', String.raw`<field name=\"pass\">hunter2</field>`,
      "<body>&lt;pass&gt;hunter2&lt;/pass&gt;</body>", "<body>&lt;field name=&quot;pass&quot;&gt;hunter2&lt;/field&gt;</body>",
    ]) expect([text, mask(text).hidden]).toEqual([text, true]);
    expect(shown(JSON.stringify({ log: 'sent {"pass":"hunter2"} to db', id: 7 }))).toBe('{"log":"[not shown: mentions pass]","id":7}');
  });

  test("an ordinary text in those forms is shown", () => {
    for (const text of [
      String.raw`log {\"payment_method\":\"card\",\"result\":\"pass\"} end`,
      String.raw`log [\"pass\", \"fail\"] end`,
      '<check result="pass">lint</check>', '<payment method="card" total="10">ok</payment>', '<item name="boarding"/> pass',
      'test name="card" took 3 ms', "status -> pass", "method => card", "from cash -> card",
      "lint --pass", "lint --pass --quiet", "tool --card-type visa", "tool --pass-rate 5", "<pay:method>card</pay:method>",
      `pass${" ".repeat(12)}30 ms`, "tests that pass    are shown", "a - pass - b", "<b>&lt;result&gt;pass&lt;/result&gt;</b>", "cash &lt; card &gt; other",
    ]) expect([text, mask(text)]).toEqual([text, { value: text, masked: 0, hidden: false }]);
  });

  test("ordinary names that look like them are not", () => {
    for (const name of ORDINARY) {
      const text = JSON.stringify({ [name]: "value", other: 7 });
      expect([name, shown(text)]).toEqual([name, text]);
    }
  });

  test("an installation adds words and never removes one", () => {
    const more = sensitiveWords(["customer_name", "address", " "]);
    expect(more.inName("customerName")).toBe("customer name");
    expect(more.inName("customer_id")).toBeUndefined();
    expect(more.inName("shippingAddress")).toBe("address");
    expect(more.inName("password")).toBe("password");
    expect(more.inText("the customer name is here")).toBe("customer name");
  });
});

describe("JSON", () => {
  test("masks by name, numbers and booleans included, and leaves null", () => {
    expect(shown('{"password":"hunter2","pin":1234,"token":null,"otp":true,"id":7}')).toBe('{"password":"[masked]","pin":"[masked]","token":null,"otp":"[masked]","id":7}');
    expect(mask('{"password":"hunter2","pin":1234}')).toMatchObject({ masked: 2, hidden: false });
    expect(shown('{"pass\\u0077ord":"hunter2","ｐassword":"hunter2","contraseña":"hunter2"}')).not.toContain("hunter2");
  });

  test("everything else stays as it was sent: large numbers, spacing, escapes, order, repeated fields", () => {
    const text = '{ "email" : "a@b.co",\n  "orderId":12345678901234567890, "rate": 1.10, "a":1,"a":2, "note":"caf\\u00e9 \\/ \\"x\\"" }';
    expect(shown(text)).toBe(text.replace("a@b.co", "[masked]"));
  });

  test("a text with nothing to mask comes back identical", () => {
    for (const text of ['{"orderId":"A-1","items":[1,2,{"sku":"x"}],"ok":true}', "plain words, nothing else", "", "[]", '{"a":"line\\nbreak"}', '<order id="5"><sku>x</sku></order>', '{"a":1', "a=1&b=2%20c"]) expect(mask(text)).toEqual({ value: text, masked: 0, hidden: false });
  });

  test("everything under a sensitive name is masked, at any depth", () => {
    expect(shown('{"auth":{"user":"bob","x":["hunter2",5,{"y":"z"}]},"a":1}')).toBe('{"auth":{"user":"[masked]","x":["[masked]","[masked]",{"y":"[masked]"}]},"a":1}');
  });

  test("a short text that mentions a sensitive word may be the name of what is beside it, before or after", () => {
    for (const text of [
      '{"name":"password","value":"hunter2"}',
      '{"value":"hunter2","Key":"DB_PASSWORD"}',
      '{"name":"password","value":{"text":["hunter2"]}}',
      '["password","hunter2"]',
      '[["user","password"],["bob","hunter2"]]',
      '{"columns":["user","password"],"rows":[["bob","hunter2"]]}',
      '{"header":"X-Api-Key","value":"hunter2"}',
    ]) expect([text, shown(text).includes("hunter2")]).toEqual([text, false]);
    expect(shown('{"list":[{"name":"password","value":"hunter2"},{"name":"sku","value":"x"}],"id":7}')).toBe('{"list":[{"name":"[masked]","value":"[masked]"},{"name":"sku","value":"x"}],"id":7}');
  });

  test("a longer text that mentions one is not shown, and what is beside it is", () => {
    expect(shown('{"log":"the login failed because the password hunter2 is not valid","id":7}')).toBe('{"log":"[not shown: mentions password]","id":7}');
    expect(shown('{"body":"a=1&user%5Bpassword%5D=hunter2 and some more words after it here","id":7}')).toBe('{"body":"[not shown: mentions password]","id":7}');
  });

  test("JSON inside JSON strings is read up to three levels, and not shown deeper", () => {
    const wrap = (value: unknown) => ({ Message: JSON.stringify(value) });
    const inner = { password: "hunter2", orderId: "A-1" };
    for (const depth of [1, 2, 3]) {
      let value: unknown = inner;
      for (let level = 0; level < depth; level += 1) value = wrap(value);
      const text = shown(JSON.stringify(value));
      expect([depth, text.includes("hunter2"), text.includes("A-1")]).toEqual([depth, false, true]);
      let read: unknown = JSON.parse(text);
      for (let level = 0; level < depth; level += 1) read = JSON.parse((read as { Message: string }).Message);
      expect(read).toEqual({ password: "[masked]", orderId: "A-1" });
    }
    const deep = shown(JSON.stringify(wrap(wrap(wrap(wrap(inner))))));
    expect(deep).not.toContain("hunter2");
  });
});

describe("any other text is not shown when it mentions a sensitive word", () => {
  const cases: Array<[string, string, string]> = [
    ["a form", "user=bob&password=hunter2&x=1", "password"],
    ["a form with brackets", "user[name]=bob&user[password]=hunter2", "password"],
    ["the same, encoded", "user%5Bname%5D=bob&user%5Bpassword%5D=hunter2", "password"],
    ["a word with a letter encoded", "p%61ssword=hunter2", "password"],
    ["encoded twice", "redirect=https%253A%252F%252Fx%253Fp%2561ssword%253Dhunter2", "password"],
    ["XML", "<user><password>hunter2</password></user>", "password"],
    ["XML, by attribute", '<param name="password">hunter2</param>', "password"],
    ["XML inside XML", "<msg>&lt;p&#97;ssword&gt;hunter2&lt;/password&gt;</msg>", "password"],
    ["multipart", 'Content-Disposition: form-data; name="password"\r\n\r\nhunter2\r\n--x', "password"],
    ["cookies", "Cookie: a=b; session=hunter2", "cookie"],
    ["single quotes", "{'user': {'password': 'hun,ter2'}}", "password"],
    ["a value with spaces", "password=correct horse battery", "password"],
    ["YAML", "password: |\n  hunter2\n", "password"],
    ["CSV", "user,password\nbob,hunter2", "password"],
    ["JSON that is cut", '{"auth":{"user":"bob","x":"hunter2', "auth"],
    ["JSON that is cut, with an escaped name", '{"p\\u0061ssword":"hunter2', "password"],
    ["a private key", "a -----BEGIN RSA PRIVATE KEY-----\nMIIB\n-----END RSA PRIVATE KEY----- b", "private key"],
    ["JSON in a log line", 'INFO payload={"password":"hunter2"} done', "password"],
    ["JSON after JSON", '{"a":1}\n{"password":"hunter2"}', "password"],
    ["Spanish", "usuario=bob contraseña=hunter2", "contrasena"],
  ];
  for (const [name, text, word] of cases) test(name, () => expect(mask(text)).toEqual(not(word)));

  test("escapes inside escapes are read three times, and a text with more is not shown", () => {
    let text = "a=b c";
    for (let round = 0; round < 5; round += 1) text = encodeURIComponent(text);
    expect(mask(text)).toEqual(not("escaped text"));
    expect(mask(encodeURIComponent("a=b c")).hidden).toBe(false);
  });

  test("the name of a field is only masked by its form", () => {
    expect(maskName("X-Api-Key", { sensitive, until: performance.now() + 5_000 }).value).toBe("X-Api-Key");
    expect(maskName("ana@example.com", { sensitive, until: performance.now() + 5_000 }).value).toBe("[masked email]");
  });
});

describe("by form, wherever it is", () => {
  const cases: Array<[string, string, string]> = [
    ["an email", "write to ana.perez+x@example.com today", "write to [masked email] today"],
    ["an email in a form", "to=ana%40example.com&x=1", "to=[masked email]&x=1"],
    ["an email cut at the end", "write to ana@exam", "write to [masked email]"],
    ["an email with accents", "write to josé@exämple.com today", "write to [masked email] today"],
    ["a JWT", `see ${JWT} ok`, "see [masked token] ok"],
    ["a bearer value", "sent Bearer abcdefgh12345 ok", "sent Bearer [masked token] ok"],
    ["a basic value", "sent Basic abcdefgh12345 ok", "sent Basic [masked token] ok"],
    ["a known prefix", "use ghp_abcdefghij0123456789 ok", "use [masked token] ok"],
    ["an access key id", "id AKIAABCDEFGHIJKLMNOP ok", "id [masked token] ok"],
    ["a connection string", "postgres://bob:hunter2@db.internal/orders", "postgres://[masked]@db.internal/orders"],
    ["a card", `paid with ${CARD} ok`, "paid with [masked card] ok"],
    ["a card with spaces", "paid with 4111 1111 1111 1111 ok", "paid with [masked card] ok"],
    ["a card with dots", "paid with 4111.1111.1111.1111 ok", "paid with [masked card] ok"],
    ["a card between underscores", `paid_${CARD}_ok`, "paid_[masked card]_ok"],
    ["a long random run", "ref 9f8e7d6c5b4a39281706f5e4d3c2b1a0 ok", "ref [masked token] ok"],
  ];
  for (const [name, text, expected] of cases) test(name, () => expect(shown(text)).toBe(expected));

  test("the same inside a JSON string, and a card as a number", () => {
    expect(shown(`{"note":"write to ana@example.com","n":${CARD}}`)).toBe('{"note":"write to [masked email]","n":"[masked card]"}');
    for (const card of [`${CARD}.0`, "4.111111111111111e15"]) expect(shown(`{"n":${card}}`)).toBe('{"n":"[masked card]"}');
    expect(shown('{"ana@example.com":1}')).toBe('{"[masked email]":1}');
  });

  test("what is an ordinary id stays", () => {
    for (const text of ["7c1f0b2e-1111-4222-8333-444455556666", "order-created-2026-12-28-for-customer-segment-a", "2026-12-28T10:00:00.000Z", "4111111111111112", "https://example.com/orders/2026/12/28/customers/fulfilment/returns/pending/list", "@bob hi", "1766900000000000"]) expect(shown(text)).toBe(text);
  });

  test("encoded content is not shown, nor decoded: only its size is", () => {
    const base64 = Buffer.from("x".repeat(20) + JSON.stringify({ password: "hunter2", list: [1, 2, 3, 4, 5, 6, 7, 8, 9] })).toString("base64");
    expect(shown(base64)).toBe(`[encoded, ${base64.length} bytes]`);
    expect(shown(`{"data":"${base64}","a":1}`)).toBe(`{"data":"[encoded, ${base64.length} bytes]","a":1}`);
    const random = Buffer.from(Array.from({ length: 1733 }, (_, index) => (index * 7919) % 256));
    expect(shown(random.toString("base64"))).toBe("[encoded, 2,312 bytes]");
    expect(shown(random.toString("hex"))).toBe("[encoded, 3,466 bytes]");
    expect(shown("a".repeat(300))).toBe("[encoded, 300 bytes]");
  });
});

describe("the limit on work", () => {
  test("past its deadline there is no text at all, never the original", () => {
    expect(() => maskText("password=hunter2", { sensitive, until: performance.now() - 1 })).toThrow(MaskTimeout);
    let clock = 0;
    expect(() => maskText('{"a":"b"}'.repeat(5_000), { sensitive, until: 10, now: () => (clock += 1) })).toThrow(MaskTimeout);
  });

  const MIB = 1024 * 1024;
  const fill = (unit: string) => unit.repeat(Math.ceil(MIB / unit.length)).slice(0, MIB);
  // One per step of the masking: what made it, or would make it, read the same text again and again.
  const SLOW: Record<string, string> = {
    "one letter": fill("a"),
    hexadecimal: fill("0123456789abcdef"),
    "dotted names": fill("a.b-c_d."),
    "names and signs": fill("a="),
    "sensitive names": fill("password="),
    "sensitive names, one per line": fill("password: x\n"),
    "a sensitive value of commas": `password=${fill(",a")}`.slice(0, MIB),
    "a sensitive value without end": `password="${fill("\\a")}`.slice(0, MIB),
    "words and spaces": fill("password "),
    "spaces after a name": `password${fill(" ")}`.slice(0, MIB),
    "names, backslashes and quotes": fill('pass\\\\\\"'),
    "names and long spaces": fill(`pass${" ".repeat(70)}`),
    "names and tabs": fill("pass\t\t\t"),
    "backslashes after a name": `pass${fill("\\")}`.slice(0, MIB),
    "names and arrows": fill("a->"),
    options: fill("--a "),
    dashes: fill("-"),
    "tags with a prefix": fill("<a:b>"),
    "names and colons": fill("a:"),
    "attributes that name": fill(' name="a"'),
    "attributes that name, in one tag": `<a ${fill('name="a" ')}`.slice(0, MIB),
    ats: fill("@"),
    "a@": fill("a@"),
    "%40": fill("a%40"),
    percents: fill("%25"),
    entities: fill("&amp;"),
    "escaped letters": fill("\\u0061 "),
    "letters with accents": fill("ñ"),
    "an address that fails": fill("a@."),
    "an address of dots": `a@${fill("a.")}`.slice(0, MIB),
    "://": fill("a://"),
    "://a:": fill("://a:b"),
    eyJ: fill("eyJ-"),
    "eyJ with dots": fill("eyJabcdefgh."),
    "Bearer and spaces": fill("Bearer   "),
    "begin key": fill("-----BEGIN "),
    "begin private key": fill("-----BEGIN PRIVATE KEY-----"),
    "end key": `-----BEGIN PRIVATE KEY-----${fill("-----END")}`.slice(0, MIB),
    digits: fill("4"),
    "groups of digits": fill("4111 "),
    "open brackets": fill("["),
    "open braces and names": fill('{"a":'),
    "sensitive braces": fill('{"auth":'),
    "closed brackets": fill("[]"),
    quotes: `{${fill('"')}`.slice(0, MIB),
    "escaped quotes": `{"a":"${fill('\\"')}`.slice(0, MIB),
    "a string without end": `{"a":"${fill("b")}`.slice(0, MIB),
    "strings and spaces": `[${fill('"a"      ')}`.slice(0, MIB),
    "bare words in brackets": `[${fill("a b,")}`.slice(0, MIB),
    "open tags": fill("<"),
    "open tags with names": fill("<a "),
    "a tag of one word": `<${fill("a")}>`.slice(0, MIB - 1) + ">",
    "a tag of attributes": `<a ${fill('b="c" ')}`.slice(0, MIB - 1) + ">",
    "a tag of open quotes": `<a ${fill("b=\"'")}`.slice(0, MIB - 1) + ">",
    "sensitive elements": fill("<password>"),
    "sensitive elements, closed": fill("<password>a</password>"),
    "elements like a sensitive one": `<password>${fill("<passwor")}`.slice(0, MIB),
    CDATA: fill("<![CDATA[>"),
    "ordinary JSON": `[${fill('{"orderId":"A-1","total":10.5,"ok":true},')}`.slice(0, MIB),
    prose: fill("the order was sent to the warehouse and came back. "),
  };

  /** A whole document of about `size` characters: the ones above are JSON that is cut. */
  const list = (unit: string) => (size: number) => `[${`${unit},`.repeat(Math.floor(size / (unit.length + 1)))}1]`;
  const DOCUMENTS: Record<string, (size: number) => string> = {
    "objects": list('{"orderId":"A-1","total":10.5,"ok":true}'),
    "names and values": list('{"name":"password","value":"a"}'),
    "rows of names": list('["password","a"]'),
    "short names beside each other": list('"password"'),
    "numbers": list("4111111111111112"),
    "empty strings": list('""'),
    "escaped quotes": (size) => `["${'\\"'.repeat(size / 2)}"]`,
    "escaped letters": (size) => `["${"\\u0061 ".repeat(size / 7)}"]`,
    "one long string": (size) => `["${"a b ".repeat(size / 4)}"]`,
    "brackets": (size) => "[".repeat(size / 2) + "]".repeat(size / 2),
    "sensitive names, one in the other": (size) => '{"auth":'.repeat(size / 9) + "1" + "}".repeat(size / 9),
    "JSON in JSON in JSON": (size) => JSON.stringify({ a: JSON.stringify({ a: JSON.stringify({ a: list('{"b":"c"}')(size / 5) }) }) }),
  };
  const INPUTS: Array<[string, (size: number) => string]> = [
    ...Object.entries(SLOW).map(([name, text]): [string, (size: number) => string] => [name, (size) => text.slice(0, size)]),
    ...Object.entries(DOCUMENTS).map(([name, build]): [string, (size: number) => string] => [`${name}, in a whole document`, build]),
  ];
  test("the documents are whole", () => {
    for (const [name, build] of Object.entries(DOCUMENTS)) expect([name, typeof JSON.parse(build(10_000))]).toEqual([name, "object"]);
  });

  for (const [name, build] of INPUTS) {
    const text = build(MIB);
    test(`1 MiB of ${name}: masked, or given up, within ${MASK_MS} ms`, () => {
      const started = performance.now();
      let gaveUp = false;
      try {
        maskText(text, { sensitive, until: started + MASK_MS });
      } catch (error) {
        expect(error).toBeInstanceOf(MaskTimeout);
        gaveUp = true;
      }
      const took = performance.now() - started;
      if (process.env.MASK_REPORT) console.log(`${name}: ${took.toFixed(0)} ms${gaveUp ? " (given up)" : ""}`);
      // A step looks at the clock before the next one starts, so the last one may end past the limit.
      expect(took).toBeLessThan(MASK_MS * 2);
    });
  }

  test("the time grows with the text, not with its square", () => {
    const time = (text: string) => {
      const started = performance.now();
      maskText(text, { sensitive, until: Infinity });
      return performance.now() - started;
    };
    for (const [name, build] of INPUTS) {
      const [quarter, whole] = [build(MIB / 4), build(MIB)];
      time(quarter);
      let [small, large] = [Infinity, Infinity];
      // The best of up to five: a busy machine only ever adds time.
      for (let tries = 0; tries < 5 && large >= Math.max(small, 2) * 12; tries += 1) {
        small = Math.min(small, time(quarter));
        large = Math.min(large, time(whole));
      }
      // Four times the text: sixteen times as long would be the square.
      expect([name, large < Math.max(small, 2) * 12]).toEqual([name, true]);
    }
  }, 60_000);
});
