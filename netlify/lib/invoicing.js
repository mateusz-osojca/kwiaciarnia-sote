/*
 * Wystawia faktury dla opłaconych zamówień i pilnuje, żeby każde zamówienie dostało dokładnie jedną.
 *
 * W magazynie Netlify Blobs są dwa rodzaje wpisów:
 *   numer/RRRR/000012  – faktura: zamówienie, stan, treść XML, numer KSeF
 *   zamowienie/cs_...  – klucz faktury dla danej płatności Stripe
 * Stany: nowa → wyslana → przyjeta albo odrzucona.
 */
const crypto = require('node:crypto');
const { buildInvoiceXml, warsawDate } = require('./ksef-xml');

const LOOKBACK_DAYS = 14;
const LATE_ALERT_MS = 20 * 3600 * 1000;
const RETRY_CODES = [405, 500, 550]; // błędy po stronie KSeF; fakturę wysyłamy ponownie

const invoiceNumber = (key) => {
  const [, year, sequence] = key.split('/');
  return 'WWW/' + Number(sequence) + '/' + year;
};

async function lastInvoiceKey(store, year) {
  const { blobs } = await store.list({ prefix: 'numer/' + year + '/' });
  return blobs.map((b) => b.key).sort().pop();
}

/* Gdy poprzednie uruchomienie przerwało się między zapisaniem numeru a powiązaniem go z zamówieniem */
async function repairLastInvoice(store, now) {
  const year = Number(warsawDate(now).slice(0, 4));
  for (const y of [year - 1, year]) {
    const key = await lastInvoiceKey(store, y);
    const record = key && await store.get(key, { type: 'json' });
    if (record) await store.set('zamowienie/' + record.sessionId, key, { onlyIfNew: true });
  }
}

async function findOrReserve(store, sessionId, now) {
  const existing = await store.get('zamowienie/' + sessionId);
  if (existing) return { key: existing, record: await store.get(existing, { type: 'json' }) };

  const year = warsawDate(now).slice(0, 4);
  const last = await lastInvoiceKey(store, year);
  let sequence = last ? Number(last.split('/')[2]) : 0;
  for (let attempt = 0; attempt < 20; attempt++) {
    sequence++;
    const key = 'numer/' + year + '/' + String(sequence).padStart(6, '0');
    const record = { sessionId, number: invoiceNumber(key), status: 'nowa' };
    const { modified } = await store.setJSON(key, record, { onlyIfNew: true });
    if (modified) {
      await store.set('zamowienie/' + sessionId, key);
      return { key, record };
    }
  }
  throw new Error('Nie udało się nadać numeru faktury');
}

async function listPaidOrders(stripe, now) {
  const orders = [];
  const sessions = stripe.checkout.sessions.list({
    status: 'complete',
    created: { gte: Math.floor(now.getTime() / 1000) - LOOKBACK_DAYS * 86400 },
    expand: ['data.payment_intent.latest_charge'],
    limit: 100,
  });
  for await (const session of sessions) {
    if (session.payment_status === 'paid' && session.metadata && session.metadata.faktura_tryb === 'ksef') {
      orders.push(session);
    }
  }
  return orders.sort((a, b) => a.created - b.created);
}

function paidAt(session) {
  const charge = session.payment_intent && session.payment_intent.latest_charge;
  return new Date(((charge && charge.created) || session.created) * 1000);
}

async function buildInvoice(stripe, session, number, config, now) {
  const items = await stripe.checkout.sessions.listLineItems(session.id, { limit: 100, expand: ['data.price.product'] });
  const lines = items.data.map((item) => ({
    name: item.description,
    quantity: item.quantity,
    unitGross: item.price.unit_amount,
    gross: item.amount_total,
    vatRate: item.price.product.metadata.typ === 'dostawa' ? config.vatRates.delivery : config.vatRates.flowers,
  }));
  const total = lines.reduce((sum, line) => sum + line.gross, 0);
  if (items.has_more || total !== session.amount_total) {
    throw new Error('Pozycje zamówienia nie zgadzają się z zapłaconą kwotą');
  }
  const m = session.metadata;
  return {
    number,
    issuedAt: now,
    paidAt: paidAt(session),
    buyer: { nip: m.faktura_nip, nazwa: m.faktura_nazwa, ulica: m.faktura_ulica, kod: m.faktura_kod, miasto: m.faktura_miasto },
    lines,
  };
}

function applyResult(record, result) {
  const { code, description, details, extensions } = result.status;
  if (code === 200) {
    record.status = 'przyjeta';
    record.ksefNumber = result.ksefNumber;
  } else if (code === 440 && record.attempts > 1 && extensions && extensions.originalKsefNumber) {
    /* Wcześniejsza próba jednak dotarła do KSeF, tylko nie zdążyliśmy tego zapisać */
    record.status = 'przyjeta';
    record.ksefNumber = extensions.originalKsefNumber;
    record.verifyUrl = '';
  } else if (RETRY_CODES.includes(code)) {
    record.status = 'nowa';
    console.error('KSeF: ponowimy wysyłkę ' + record.number + ':', code, description);
  } else {
    record.status = 'odrzucona';
    record.error = [code, description].concat(details || []).join(' ');
  }
}

async function processOrder(session, { stripe, store, ksef, config, notify, now }) {
  const isIndexed = await store.get('zamowienie/' + session.id);
  const charge = session.payment_intent && session.payment_intent.latest_charge;
  if (!isIndexed && charge && charge.amount_refunded > 0) return; // zwrot przed wystawieniem faktury

  const { key, record } = await findOrReserve(store, session.id, now);
  const save = () => store.setJSON(key, record);

  try {
    if (record.status === 'nowa') {
      const invoice = await buildInvoice(stripe, session, record.number, config, now);
      record.xml = buildInvoiceXml(invoice, config);
      const [year, month, day] = warsawDate(now).split('-');
      record.verifyUrl = config.qrUrl + '/invoice/' + config.seller.nip + '/' + [day, month, year].join('-') + '/' +
        crypto.createHash('sha256').update(record.xml, 'utf8').digest('base64url');
      if (!ksef.accessToken) await ksef.login();
      record.attempts = (record.attempts || 0) + 1;
      await save(); // przed wysyłką, żeby po przerwaniu rozpoznać własny duplikat
      record.refs = await ksef.sendInvoice(record.xml);
      record.status = 'wyslana';
      await save();
    }
    if (record.status === 'wyslana') {
      const result = await ksef.waitForResult(record.refs);
      if (result) {
        applyResult(record, result);
        await save();
      }
    }
  } catch (err) {
    console.error('KSeF: faktura ' + record.number + ':', err.message);
    record.lastError = err.message;
    await save();
  }

  const isDone = record.status === 'przyjeta' || record.status === 'odrzucona';
  const isLate = !isDone && !record.lateAlert && now - paidAt(session) > LATE_ALERT_MS;
  if ((isDone && !record.notified) || isLate) {
    await notify(session, record);
    if (isDone) record.notified = true;
    else record.lateAlert = true;
    await save();
  }
}

/* deadline: chwila, po której nie zaczynamy kolejnego zamówienia (limit czasu funkcji) */
async function processInvoices(deps, deadline = Infinity) {
  await repairLastInvoice(deps.store, deps.now);
  for (const session of await listPaidOrders(deps.stripe, deps.now)) {
    if (Date.now() > deadline) break; // reszta przy następnym uruchomieniu
    try {
      await processOrder(session, deps);
    } catch (err) {
      console.error('KSeF: zamówienie ' + session.id + ':', err.message);
    }
  }
}

module.exports = { processInvoices };
