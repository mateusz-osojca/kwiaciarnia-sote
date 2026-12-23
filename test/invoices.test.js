const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');

const { isValidNip, parseInvoiceData } = require('../netlify/lib/invoice-data');
const { getKsefConfig } = require('../netlify/lib/ksef-config');
const { buildInvoiceXml } = require('../netlify/lib/ksef-xml');
const { processInvoices } = require('../netlify/lib/invoicing');

const env = {
  KSEF_SRODOWISKO: 'prod', KSEF_TOKEN: 't', STRIPE_SECRET_KEY: 'sk_live_x',
};
const config = getKsefConfig(env);
const now = new Date('2027-01-05T12:00:00Z');
const tag = (xml, name) => (xml.match(new RegExp('<' + name + '>([^<]*)<')) || [])[1];

test('NIP: suma kontrolna', () => {
  assert.ok(isValidNip('5265877635'));
  assert.ok(!isValidNip('5265877636'));
  assert.ok(!isValidNip('0000000000'));
  assert.ok(!isValidNip('123'));
});

test('dane do faktury: poprawne i z brakami', () => {
  const address = { ulica: 'ul. Różana 5', kod: '70-001', miasto: 'Szczecin' };
  assert.strictEqual(parseInvoiceData(undefined), null);
  assert.strictEqual(parseInvoiceData({ nip: 'PL 526-587-76-35', nazwa: 'X', ...address }).nip, '5265877635');
  assert.throws(() => parseInvoiceData({ nazwa: 'Jan Nowak', ...address }), /NIP/);
  assert.throws(() => parseInvoiceData({ nip: '1', nazwa: 'X', ...address }), /NIP/);
  assert.throws(() => parseInvoiceData({ nip: '5265877635', nazwa: '', ...address }), /Uzupełnij/);
  assert.throws(() => parseInvoiceData({ nip: '5265877635', nazwa: 'X', ...address, kod: '70001' }), /00-000/);
});

test('KSeF działa tylko z kompletem ustawień i pasującym trybem Stripe', () => {
  assert.ok(config);
  for (const name of Object.keys(env)) assert.strictEqual(getKsefConfig({ ...env, [name]: '' }), null, name);
  assert.strictEqual(getKsefConfig({ ...env, KSEF_SRODOWISKO: 'test' }), null);
  assert.ok(isValidNip(config.seller.nip));
  const testEnv = { ...env, KSEF_SRODOWISKO: 'test', STRIPE_SECRET_KEY: 'sk_test_x' };
  assert.strictEqual(getKsefConfig(testEnv), null);
  assert.strictEqual(getKsefConfig({ ...testEnv, KSEF_NIP_TESTOWY: '5265877635' }).seller.nip, '5265877635');
  const demo = getKsefConfig({ ...testEnv, KSEF_SRODOWISKO: 'demo' });
  assert.strictEqual(demo.seller.nip, config.seller.nip);
  assert.notStrictEqual(demo.seller.name, config.seller.name);
});

const invoice = {
  number: 'WWW/1/2027', issuedAt: now, paidAt: now,
  buyer: { nip: '5265877635', nazwa: 'Róża & <Syn>', ulica: 'ul. Różana 5', kod: '70-001', miasto: 'Szczecin' },
  lines: [
    { name: 'Multibloom (S)', quantity: 2, unitGross: 15000, gross: 30000, vatRate: 8 },
    { name: 'Dostawa (2,1 km)', quantity: 1, unitGross: 2500, gross: 2500, vatRate: 8 },
  ],
};

test('XML: VAT od sumy brutto, dane nabywcy bez łamania XML', () => {
  const xml = buildInvoiceXml(invoice, config);
  assert.strictEqual(tag(xml, 'P_13_2'), '300.93');
  assert.strictEqual(tag(xml, 'P_14_2'), '24.07');
  assert.strictEqual(tag(xml, 'P_15'), '325.00');
  assert.ok(xml.includes('Róża &amp; &lt;Syn&gt;'));
  assert.ok(!xml.includes('<P_6>'));
});

test('XML: dostawa z inną stawką i zapłata poprzedniego dnia czasu polskiego', () => {
  const lines = [invoice.lines[0], { ...invoice.lines[1], vatRate: 23 }];
  const xml = buildInvoiceXml({ ...invoice, lines, issuedAt: new Date('2027-01-05T23:30:00Z'), paidAt: now }, config);
  assert.strictEqual(tag(xml, 'P_1'), '2027-01-06');
  assert.strictEqual(tag(xml, 'P_6'), '2027-01-05');
  assert.deepStrictEqual(['P_13_1', 'P_14_1', 'P_13_2', 'P_14_2', 'P_15'].map((n) => tag(xml, n)),
    ['20.33', '4.67', '277.78', '22.22', '325.00']);
});

/* ── Wystawianie ── */

class FakeStore {
  constructor() { this.data = new Map(); }
  async get(key, { type } = {}) {
    const value = this.data.get(key);
    return value === undefined ? null : type === 'json' ? JSON.parse(value) : value;
  }
  async set(key, value, { onlyIfNew } = {}) {
    if (onlyIfNew && this.data.has(key)) return { modified: false };
    this.data.set(key, value);
    return { modified: true };
  }
  async setJSON(key, value, options) { return this.set(key, JSON.stringify(value), options); }
  async list({ prefix }) { return { blobs: [...this.data.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key })) }; }
}

const order = (id, extra = {}) => ({
  id, created: now / 1000 - 600, payment_status: 'paid', amount_total: 15000,
  payment_intent: { latest_charge: { created: now / 1000 - 300, amount_refunded: 0 } },
  metadata: {
    faktura_tryb: 'ksef', faktura_nip: '5265877635', faktura_nazwa: 'X', faktura_ulica: 'U 1', faktura_kod: '70-001', faktura_miasto: 'Szczecin',
  },
  ...extra,
});

function setup(orders, results) {
  const sent = [];
  const mails = [];
  const deps = {
    store: new FakeStore(), config: { ...config, vatRates: { flowers: 8, delivery: 23 } }, now,
    stripe: { checkout: { sessions: {
      list: () => (async function* () { yield* orders; })(),
      listLineItems: async () => ({ data: [{ description: 'Multibloom (S)', quantity: 1, amount_total: 12500, price: { unit_amount: 12500, product: { metadata: {} } } },
        { description: 'Dostawa (2,1 km)', quantity: 1, amount_total: 2500, price: { unit_amount: 2500, product: { metadata: { typ: 'dostawa' } } } }] }),
    } } },
    ksef: {
      accessToken: 'x',
      sendInvoice: async (xml) => { sent.push(tag(xml, 'P_2')); return {}; },
      waitForResult: async () => {
        const next = results.length > 1 ? results.shift() : results[0];
        if (next instanceof Error) throw next;
        return next;
      },
    },
    notify: async (session, record) => { mails.push([session.id, record.status, record.ksefNumber]); },
  };
  return { deps, sent, mails, record: (n) => deps.store.get('numer/2027/00000' + n, { type: 'json' }) };
}
const ok = { status: { code: 200 }, ksefNumber: 'KSEF-1' };

test('każde zamówienie dostaje jedną fakturę z kolejnym numerem', async () => {
  const { deps, sent, mails, record } = setup([
    order('cs_1'), order('cs_2'),
    order('cs_reczna', { metadata: { faktura_tryb: 'recznie' } }),
    order('cs_nieoplacona', { payment_status: 'unpaid' }),
    order('cs_zwrot', { payment_intent: { latest_charge: { created: 1, amount_refunded: 15000 } } }),
  ], [ok]);
  await processInvoices(deps);
  await processInvoices(deps);
  assert.deepStrictEqual(sent, ['WWW/1/2027', 'WWW/2/2027']);
  assert.deepStrictEqual((await record(1)).xml.match(/<P_12>\d+/g), ['<P_12>8', '<P_12>23']);
  assert.deepStrictEqual(mails, [['cs_1', 'przyjeta', 'KSEF-1'], ['cs_2', 'przyjeta', 'KSEF-1']]);
});

test('przerwana wysyłka: ten sam numer, a duplikat w KSeF oznacza sukces', async () => {
  const { deps, sent, mails } = setup([order('cs_1')],
    [{ status: { code: 440, extensions: { originalKsefNumber: 'KSEF-0' } } }]);
  const send = deps.ksef.sendInvoice;
  deps.ksef.sendInvoice = async (xml) => { await send(xml); throw new Error('timeout'); };
  await processInvoices(deps);
  assert.deepStrictEqual(mails, []);
  deps.ksef.sendInvoice = send;
  await processInvoices(deps);
  assert.deepStrictEqual(sent, ['WWW/1/2027', 'WWW/1/2027']);
  assert.deepStrictEqual(mails, [['cs_1', 'przyjeta', 'KSEF-0']]);
});

test('duplikat przy pierwszej próbie to cudza faktura, więc trzeba reagować ręcznie', async () => {
  const { deps, mails } = setup([order('cs_1')], [{ status: { code: 440, extensions: { originalKsefNumber: 'KSEF-0' } } }]);
  await processInvoices(deps);
  assert.strictEqual(mails[0][1], 'odrzucona');
});

test('KSeF jeszcze przetwarza: sprawdzamy później, bez ponownej wysyłki', async () => {
  const { deps, sent, mails } = setup([order('cs_1')], [null, new Error('HTTP 503'), ok]);
  await processInvoices(deps);
  await processInvoices(deps);
  await processInvoices(deps);
  assert.strictEqual(sent.length, 1);
  assert.strictEqual(mails.length, 1);
});

test('błąd wewnętrzny KSeF ponawia, błąd faktury powiadamia raz', async () => {
  const { deps, sent, mails, record } = setup([order('cs_1')], [{ status: { code: 550 } }, { status: { code: 450, description: 'Zła' } }]);
  await processInvoices(deps);
  assert.strictEqual((await record(1)).status, 'nowa');
  await processInvoices(deps);
  await processInvoices(deps);
  assert.strictEqual(sent.length, 2);
  assert.deepStrictEqual(mails.map((m) => m[1]), ['odrzucona']);
});

test('awaria logowania: jedno ostrzeżenie po dobie i dalsze próby', async () => {
  const { deps, mails, record } = setup([order('cs_1')], [ok]);
  deps.ksef.accessToken = null;
  deps.ksef.login = async () => { throw new Error('brak KSeF'); };
  await processInvoices(deps);
  assert.strictEqual(mails.length, 0);
  deps.now = new Date(now.getTime() + 24 * 3600 * 1000);
  await processInvoices(deps);
  await processInvoices(deps);
  assert.deepStrictEqual(mails.map((m) => m[1]), ['nowa']);
  assert.strictEqual((await record(1)).lastError, 'brak KSeF');
});

test('numer zapisany bez powiązania z zamówieniem nie tworzy drugiej faktury', async () => {
  const { deps, sent } = setup([order('cs_0', { created: 1 }), order('cs_1')], [ok]);
  await deps.store.setJSON('numer/2027/000001', { sessionId: 'cs_1', number: 'WWW/1/2027', status: 'nowa' });
  await processInvoices(deps);
  assert.deepStrictEqual(sent, ['WWW/2/2027', 'WWW/1/2027']);
});

test('klient KSeF: szyfrowanie zgodne z dokumentacją', async (t) => {
  const { KsefClient } = require('../netlify/lib/ksef-client');
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  t.mock.method(crypto, 'X509Certificate', function () { return { publicKey }; });
  const decrypt = (b64) => crypto.privateDecrypt(
    { key: privateKey, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, Buffer.from(b64, 'base64'));
  const key = { certificate: '', publicKeyId: 'k', validFrom: '2020-01-01', validTo: '2099-01-01' };
  const requests = {};
  const answers = {
    'GET /security/public-key-certificates': [{ ...key, usage: ['KsefTokenEncryption'] }, { ...key, usage: ['SymmetricKeyEncryption'] }],
    'POST /auth/challenge': { challenge: 'c', timestampMs: 123 },
    'POST /auth/ksef-token': { referenceNumber: 'a', authenticationToken: { token: 'tmp' } },
    'GET /auth/rev2/a': { status: { code: 200 } },
    'POST /auth/token/redeem': { accessToken: { token: 'jwt' } },
    'POST /sessions/online': { referenceNumber: 's' },
    'POST /sessions/online/s/invoices': { referenceNumber: 'i' },
    'POST /sessions/online/s/close': null,
  };
  t.mock.method(global, 'fetch', async (url, options) => {
    const id = options.method + ' ' + url.replace(config.apiUrl, '');
    assert.ok(id in answers, id);
    requests[id] = { ...options, body: options.body && JSON.parse(options.body) };
    return answers[id] ? Response.json(answers[id]) : new Response(null, { status: 204 });
  });

  assert.deepStrictEqual(await new KsefClient(config).sendInvoice('<a>ż</a>'), { sessionRef: 's', invoiceRef: 'i' });
  assert.strictEqual(decrypt(requests['POST /auth/ksef-token'].body.encryptedToken).toString(), 't|123');
  const { encryption } = requests['POST /sessions/online'].body;
  const { body, headers } = requests['POST /sessions/online/s/invoices'];
  const decipher = crypto.createDecipheriv('aes-256-cbc', decrypt(encryption.encryptedSymmetricKey), Buffer.from(encryption.initializationVector, 'base64'));
  assert.strictEqual(decipher.update(body.encryptedInvoiceContent, 'base64', 'utf8') + decipher.final('utf8'), '<a>ż</a>');
  assert.strictEqual(headers.Authorization, 'Bearer jwt');
});
