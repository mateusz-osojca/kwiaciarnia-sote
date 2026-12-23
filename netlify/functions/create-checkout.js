const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
const { quoteDelivery, DeliveryError } = require('../lib/delivery');
const { parseInvoiceData, InvoiceDataError } = require('../lib/invoice-data');
const { getKsefConfig } = require('../lib/ksef-config');

/* Dane do faktury w metadanych płatności; faktury dla firm wystawia potem funkcja ksef-invoices */
function invoiceMetadata(invoice) {
  if (!invoice) return {};
  return {
    faktura_tryb:   invoice.typ === 'firma' && getKsefConfig() ? 'ksef' : 'recznie',
    faktura_nip:    invoice.nip,
    faktura_nazwa:  invoice.nazwa,
    faktura_ulica:  invoice.ulica,
    faktura_kod:    invoice.kod,
    faktura_miasto: invoice.miasto,
  };
}

/* ── Authoritative price table – never trust the browser ── */
const SIZE_PRICES = { XS: 100, S: 150, M: 250, L: 350, XL: 450, XXL: 650 };

exports.handler = async function (event) {
  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, body: 'Method Not Allowed' };
  }

  try {
    const data = JSON.parse(event.body);
    const items = data.items || [];

    if (!items.length) {
      return {
        statusCode: 400,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ error: 'Koszyk jest pusty' }),
      };
    }

    const invoice = parseInvoiceData(data.faktura);
    const line_items = [];

    for (const item of items) {
      const serverPrice = SIZE_PRICES[item.size];
      if (!serverPrice) {
        return {
          statusCode: 400,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ error: 'Nieprawidłowy rozmiar: ' + item.size }),
        };
      }
      const qty = Math.max(1, Math.floor(Number(item.qty) || 1));
      line_items.push({
        price_data: {
          currency: 'pln',
          product_data: { name: item.name + ' (' + item.size + ')' },
          unit_amount: serverPrice * 100,
        },
        quantity: qty,
      });
    }

    const isDelivery = data.dostawa === 'Dostawa pod adres';
    let koszyk = data.koszyk || '';
    let adres = '';
    if (isDelivery) {
      /* Opłata liczona od nowa na serwerze; adres poza zasięgiem odrzuca zamówienie */
      const quote = await quoteDelivery(data.adres_dostawy);
      adres = quote.address;
      koszyk = koszyk.replace(/\nDostawa[^\n]*$/, '').substring(0, 450) +
        '\nDostawa (' + quote.distance + ') = ' + quote.fee + ' zł';
      line_items.push({
        price_data: {
          currency: 'pln',
          product_data: { name: 'Dostawa (' + quote.distance + ')' },
          unit_amount: quote.fee * 100,
        },
        quantity: 1,
      });
    }

    const session = await stripe.checkout.sessions.create({
      payment_method_types: ['card', 'blik', 'p24'],
      locale: 'pl',
      line_items: line_items,
      mode: 'payment',
      customer_email: data.email_zamawiajacego,
      metadata: {
        koszyk:          koszyk.substring(0, 500),
        razem:           data.razem || '',
        zamawiajacy:     data.imie_zamawiajacego || '',
        tel_zamawiajacy: data.telefon_zamawiajacego || '',
        odbiorca:        data.imie_odbiorcy || '',
        tel_odbiorca:    data.telefon_odbiorcy || '',
        dostawa:         data.dostawa || '',
        data_godzina:    data.data ? data.data + ' / ' + data.godzina : '',
        adres:           adres,
        bilecik:         data.bilecik || '',
        zyczenia:        (data.zyczenia || '').substring(0, 500),
        uwagi:           (data.uwagi || '').substring(0, 500),
        ...invoiceMetadata(invoice),
      },
      success_url: process.env.URL + '/potwierdzenie.html',
      cancel_url:  process.env.URL + '/sklep.html',
    });

    return {
      statusCode: 200,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: session.url }),
    };
  } catch (err) {
    if (err instanceof InvoiceDataError) {
      return {
        statusCode: 400,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ error: err.message }),
      };
    }
    if (err instanceof DeliveryError) {
      return {
        statusCode: err.statusCode,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ error: err.message, code: err.code }),
      };
    }
    console.error('Stripe error:', err);
    return {
      statusCode: 500,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ error: 'Błąd serwera' }),
    };
  }
};
