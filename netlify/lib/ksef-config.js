/*
 * Ustawienia faktur w KSeF ze zmiennych środowiskowych Netlify (opis w WDROZENIE.md).
 * Dopóki brakuje którejkolwiek, strona nie wystawia faktur, a dane klienta trafiają tylko do maila z zamówieniem.
 */
const ENVIRONMENTS = {
  test: { api: 'https://api-test.ksef.mf.gov.pl/v2', qr: 'https://qr-test.ksef.mf.gov.pl' },
  demo: { api: 'https://api-demo.ksef.mf.gov.pl/v2', qr: 'https://qr-demo.ksef.mf.gov.pl' },
  prod: { api: 'https://api.ksef.mf.gov.pl/v2', qr: 'https://qr.ksef.mf.gov.pl' },
};
const SELLER = {
  nip: '9552221519',
  name: 'Kwiaciarnia Sote Ada Kępa',
  address1: 'ul. Ks. Bogusława 42/2a',
  address2: '70-440 Szczecin',
};
const FLOWERS_VAT = 8; // bukiety i kwiaty cięte
const DELIVERY_VAT_RATES = ['23', '8'];

function getKsefConfig(env = process.env) {
  const name = env.KSEF_SRODOWISKO;
  const urls = Object.hasOwn(ENVIRONMENTS, name || '') ? ENVIRONMENTS[name] : null;
  /* Poza produkcją Ministerstwo każe wpisywać zmyślone dane. Wyjątkiem jest NIP w demo, bo loguje się tam prawdziwa firma. */
  const seller = name === 'prod' ? SELLER : {
    nip: name === 'demo' ? SELLER.nip : env.KSEF_NIP_TESTOWY,
    name: 'Testowa Kwiaciarnia',
    address1: 'ul. Zmyślona 1',
    address2: '00-001 Warszawa',
  };
  if (!urls || !env.KSEF_TOKEN || !seller.nip || !DELIVERY_VAT_RATES.includes(env.KSEF_VAT_DOSTAWA)) {
    return null;
  }
  /* Prawdziwe zamówienia tylko do prawdziwego KSeF, testowe płatności tylko do testowego */
  const isLive = /^(sk|rk)_live_/.test(env.STRIPE_SECRET_KEY || '');
  if (isLive !== (name === 'prod')) {
    console.error('KSeF: KSEF_SRODOWISKO=' + name + ' nie pasuje do trybu klucza Stripe, faktury są wyłączone');
    return null;
  }
  return {
    environment: name,
    apiUrl: urls.api,
    qrUrl: urls.qr,
    token: env.KSEF_TOKEN,
    vatRates: { flowers: FLOWERS_VAT, delivery: Number(env.KSEF_VAT_DOSTAWA) },
    seller,
  };
}

module.exports = { getKsefConfig };
