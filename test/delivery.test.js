const test = require('node:test');
const assert = require('node:assert');
const Module = require('node:module');

/* Stripe i Google są podstawione, testy nie łączą się z siecią */
let stripeCalls = [];
const realLoad = Module._load;
Module._load = function (name, ...rest) {
  if (name === 'stripe') {
    return () => ({ checkout: { sessions: { create: async (p) => { stripeCalls.push(p); return { url: 'https://stripe.test/s' }; } } } });
  }
  return realLoad.call(this, name, ...rest);
};

const { feeForDistance, formatKm } = require('../netlify/lib/delivery');
const checkout = require('../netlify/functions/create-checkout').handler;
const quote = require('../netlify/functions/delivery-quote').handler;

const address = { street: 'ul. Testowa 1', zip: '70-001', city: 'Szczecin' };
const post = (body) => ({ httpMethod: 'POST', body: JSON.stringify(body) });
const order = (extra) => post({
  items: [{ name: 'Multibloom', size: 'S', qty: 1 }],
  koszyk: 'Multibloom (S) × 1 = 150 zł\nDostawa = 1 zł',
  dostawa: 'Dostawa pod adres',
  adres_dostawy: address,
  ...extra,
});

function google(meters, found = {}, status = 200) {
  global.fetch = async (url) => new Response(JSON.stringify(url.includes('/geocode/') ? {
    status: 'OK',
    results: [{
      place_id: 'x',
      types: found.types || ['street_address'],
      partial_match: found.partial,
      address_components: [
        { types: ['locality', 'political'], long_name: found.city || 'Szczecin' },
        { types: ['postal_code'], long_name: found.zip || '70-001' },
      ],
    }],
  } : {
    routes: meters === null ? [] : [{ distanceMeters: meters }],
    geocodingResults: { origin: { placeId: 'shop' } },
  }), { status });
}

const codeFor = async (extra) => JSON.parse((await quote(post({ ...address, ...extra }))).body).code;

test.beforeEach(() => {
  stripeCalls = [];
  process.env.GOOGLE_MAPS_API_KEY = 'test';
  console.error = () => {};
});

test('progi cenowe wraz z wartościami granicznymi', () => {
  const cases = [[0, 25], [3000, 25], [3001, 30], [5000, 30], [5001, 35], [8000, 35], [8001, 40],
    [12000, 40], [12001, 45], [15000, 45], [15001, null], [80000, null]];
  for (const [m, fee] of cases) assert.strictEqual(feeForDistance(m), fee, m + ' m');
  assert.strictEqual(formatKm(15001), '15,1 km');
});

test('wycena zwraca opłatę i odległość', async () => {
  google(6400);
  const r = await quote(post(address));
  assert.strictEqual(r.statusCode, 200);
  assert.deepStrictEqual(JSON.parse(r.body), { fee: 35, distance: '6,4 km' });
});

test('Stripe dostaje opłatę policzoną na serwerze, nie z przeglądarki', async () => {
  google(9000);
  const r = await checkout(order());
  assert.strictEqual(r.statusCode, 200);
  assert.strictEqual(stripeCalls[0].line_items[1].price_data.unit_amount, 4000);
  assert.strictEqual(stripeCalls[0].metadata.koszyk, 'Multibloom (S) × 1 = 150 zł\nDostawa (9,0 km) = 40 zł');
  assert.strictEqual(stripeCalls[0].metadata.adres, 'ul. Testowa 1, 70-001 Szczecin');
});

test('powyżej 15 km zamówienie jest odrzucane bez płatności', async () => {
  google(15001);
  const r = await checkout(order());
  assert.strictEqual(r.statusCode, 422);
  assert.strictEqual(JSON.parse(r.body).code, 'too_far');
  assert.match(JSON.parse(r.body).error, /Nie przyjmujemy zamówień/);
  assert.strictEqual(stripeCalls.length, 0);
});

test('niedokładny adres, awaria Google i brak klucza nie przepuszczają zamówienia', async () => {
  google(2000, { types: ['route'] });
  assert.strictEqual(JSON.parse((await checkout(order())).body).code, 'address_not_found');
  google(null);
  assert.strictEqual(JSON.parse((await checkout(order())).body).code, 'address_not_found');
  google(2000, {}, 500);
  assert.strictEqual((await checkout(order())).statusCode, 503);
  delete process.env.GOOGLE_MAPS_API_KEY;
  assert.strictEqual((await checkout(order())).statusCode, 503);
  assert.strictEqual((await checkout(order({ adres_dostawy: { ...address, zip: '7' } }))).statusCode, 400);
  assert.strictEqual(stripeCalls.length, 0);
});

test('adres dopasowany przez Google do innego miejsca jest odrzucany', async () => {
  google(1606, { city: 'Szczecin', zip: '71-404' });
  assert.strictEqual(await codeFor({ zip: '72-100', city: 'Goleniów' }), 'address_not_found');
  assert.strictEqual(await codeFor({ zip: '78-400', city: 'Szczecinek' }), 'address_not_found');
  google(2552, { partial: true });
  assert.strictEqual(await codeFor(), 'address_not_found');
});

test('wystarczy zgodna miejscowość albo zgodny kod pocztowy', async () => {
  google(5000, { city: 'Szczecin', zip: '70-786' });
  assert.strictEqual(await codeFor({ zip: '70-784', city: 'szczecin-Dąbie' }), undefined);
  google(5000, { city: 'Mierzyn', zip: '72-006' });
  assert.strictEqual(await codeFor({ zip: '72-006', city: 'Szczecin' }), undefined);
});

test('chwilowy błąd Google jest ponawiany raz', async () => {
  google(2000);
  const ok = global.fetch;
  let calls = 0;
  global.fetch = async (url) => (++calls === 1 ? new Response('{}', { status: 503 }) : ok(url));
  assert.strictEqual(await codeFor(), undefined);
  assert.strictEqual(calls, 3);
});

test('odbiór osobisty nie pyta Google i nie ma opłaty', async () => {
  global.fetch = () => { throw new Error('nie powinno być zapytania'); };
  const r = await checkout(order({ dostawa: 'Odbiór osobisty', adres_dostawy: null, koszyk: 'x' }));
  assert.strictEqual(r.statusCode, 200);
  assert.strictEqual(stripeCalls[0].line_items.length, 1);
});

test('dane do faktury trafiają do płatności, a błędny NIP zatrzymuje zamówienie', async () => {
  const faktura = { typ: 'firma', nip: '526-587-76-35', nazwa: 'Firma X', ulica: 'ul. A 1', kod: '70-001', miasto: 'Szczecin' };
  stripeCalls = [];
  const ok = await checkout(order({ dostawa: 'Odbiór osobisty', faktura }));
  assert.strictEqual(ok.statusCode, 200);
  assert.strictEqual(stripeCalls[0].metadata.faktura_nip, '5265877635');
  assert.strictEqual(stripeCalls[0].metadata.faktura_tryb, 'recznie'); // KSeF nie jest tu skonfigurowany

  const bad = await checkout(order({ dostawa: 'Odbiór osobisty', faktura: { ...faktura, nip: '123' } }));
  assert.strictEqual(bad.statusCode, 400);
  assert.strictEqual(stripeCalls.length, 1);

  await checkout(order({ dostawa: 'Odbiór osobisty' }));
  assert.ok(!('faktura_tryb' in stripeCalls[1].metadata));
});
