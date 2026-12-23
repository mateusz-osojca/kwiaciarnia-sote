const { quoteDelivery, DeliveryError } = require('../lib/delivery');

/* Wycena dostawy pokazywana w formularzu. Ostateczną opłatę liczy ponownie create-checkout. */
exports.handler = async function (event) {
  const json = (statusCode, body) => ({
    statusCode,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, body: 'Method Not Allowed' };
  }

  try {
    const quote = await quoteDelivery(JSON.parse(event.body));
    return json(200, { fee: quote.fee, distance: quote.distance });
  } catch (err) {
    if (err instanceof DeliveryError) {
      return json(err.statusCode, { error: err.message, code: err.code });
    }
    console.error('Delivery quote error:', err);
    return json(500, { error: 'Błąd serwera', code: 'unavailable' });
  }
};
