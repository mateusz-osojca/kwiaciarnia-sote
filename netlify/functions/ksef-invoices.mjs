/* Co 15 minut wystawia w KSeF faktury do opłaconych zamówień. Nic nie robi, dopóki KSeF nie jest skonfigurowany. */
import Stripe from 'stripe';
import { getStore } from '@netlify/blobs';
import configModule from '../lib/ksef-config.js';
import clientModule from '../lib/ksef-client.js';
import invoicing from '../lib/invoicing.js';

const TIME_FOR_NEW_ORDERS_MS = 8000; // jedno zamówienie zwykle trwa kilka sekund, limit funkcji to 30 s

async function notify(session, record) {
  const texts = {
    przyjeta: ['Sote - faktura w KSeF', 'Faktura jest w KSeF. Nic nie trzeba robić.'],
    odrzucona: ['Sote - faktura ODRZUCONA przez KSeF', 'KSeF odrzucił fakturę. Wystaw ją ręcznie w Aplikacji Podatnika KSeF.'],
  };
  const [subject, info] = texts[record.status] ||
    ['Sote - faktura CZEKA na wysłanie do KSeF', 'Od zapłaty minęła prawie doba, a faktury nadal nie ma w KSeF. Strona próbuje dalej.'];
  const m = session.metadata;
  const response = await fetch('https://formspree.io/f/' + process.env.FORMSPREE_FORM_ID, {
    method: 'POST',
    headers: { 'Accept': 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      _subject: subject,
      informacja: info,
      numer_faktury: record.number,
      numer_ksef: record.ksefNumber || 'brak',
      podglad: record.verifyUrl && record.status === 'przyjeta' ? record.verifyUrl : '',
      blad: record.status === 'przyjeta' ? '' : (record.error || record.lastError || ''),
      nabywca: m.faktura_nazwa + ', NIP ' + m.faktura_nip,
      kwota: (session.amount_total / 100) + ' zł',
      zamawiajacy: m.zamawiajacy || '',
    }),
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error('Formspree: HTTP ' + response.status);
}

export default async () => {
  const config = configModule.getKsefConfig();
  if (!config) return;
  await invoicing.processInvoices({
    stripe: new Stripe(process.env.STRIPE_SECRET_KEY),
    store: getStore({ name: 'faktury-' + config.environment, consistency: 'strong' }),
    ksef: new clientModule.KsefClient(config),
    config,
    notify,
    now: new Date(),
  }, Date.now() + TIME_FOR_NEW_ORDERS_MS);
};

export const config = { schedule: '*/15 * * * *' };
