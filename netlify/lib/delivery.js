/*
 * Koszt dostawy według odległości samochodem od kwiaciarni.
 * Adres sprawdza Google Geocoding API, a odległość liczy Google Routes API (zmienna środowiskowa GOOGLE_MAPS_API_KEY).
 */
const SHOP_ADDRESS = 'ul. Księcia Bogusława X 42/2a, 70-440 Szczecin, Polska';
const SHOP_PHONE = '724 459 778';

/* Górna granica należy do tańszego progu: równo 3 km = 25 zł, równo 15 km = 45 zł. */
const DELIVERY_TIERS = [
  { maxKm: 3,  fee: 25 },
  { maxKm: 5,  fee: 30 },
  { maxKm: 8,  fee: 35 },
  { maxKm: 12, fee: 40 },
  { maxKm: 15, fee: 45 },
];
const MAX_KM = DELIVERY_TIERS[DELIVERY_TIERS.length - 1].maxKm;

/* Google potrafi dopasować samą ulicę lub miasto; do wyceny potrzebny jest konkretny budynek. */
const PRECISE_TYPES = ['street_address', 'premise', 'subpremise', 'establishment', 'point_of_interest'];

const ROUTES_URL = 'https://routes.googleapis.com/directions/v2:computeRoutes';
const GEOCODE_URL = 'https://maps.googleapis.com/maps/api/geocode/json';
const TIMEOUT_MS = 2300; // dwa zapytania po dwie próby muszą się zmieścić w limicie 10 s funkcji Netlify

class DeliveryError extends Error {
  constructor(code, statusCode, message) {
    super(message);
    this.code = code;
    this.statusCode = statusCode;
  }
}

function unavailable() {
  return new DeliveryError('unavailable', 503,
    'Nie udało się teraz obliczyć kosztu dostawy. Spróbuj ponownie za chwilę lub zadzwoń: ' + SHOP_PHONE + '.');
}

/* Zwraca opłatę w zł albo null, gdy adres jest poza zasięgiem dostawy. */
function feeForDistance(meters) {
  const tier = DELIVERY_TIERS.find((t) => meters <= t.maxKm * 1000);
  return tier ? tier.fee : null;
}

/* Zaokrąglenie w górę, żeby np. 15,02 km nie wyświetlało się jako "15,0 km". */
function formatKm(meters) {
  return (Math.ceil(meters / 100) / 10).toFixed(1).replace('.', ',') + ' km';
}

function normalizeAddress(input) {
  const clean = (v) => String(v || '').replace(/\s+/g, ' ').trim();
  const street = clean(input && input.street);
  const zip = clean(input && input.zip);
  const city = clean(input && input.city);

  if (!street || !city || street.length > 150 || city.length > 80) {
    throw new DeliveryError('invalid_address', 400, 'Podaj pełny adres dostawy: ulicę z numerem, kod pocztowy i miasto.');
  }
  if (!/^\d{2}-\d{3}$/.test(zip)) {
    throw new DeliveryError('invalid_address', 400, 'Podaj kod pocztowy w formacie 00-000.');
  }
  return { text: street + ', ' + zip + ' ' + city, zip, city };
}

function addressNotFound() {
  return new DeliveryError('address_not_found', 422,
    'Nie znaleźliśmy tego adresu. Sprawdź ulicę, numer domu, kod i miasto lub zadzwoń: ' + SHOP_PHONE + '.');
}

/* Ponawia raz przy błędzie sieci lub awarii Google; błędy 4xx (np. zły klucz) od razu przerywają */
async function callGoogle(name, url, options) {
  for (let attempt = 1; ; attempt++) {
    let retry = true;
    try {
      const response = await fetch(url, { ...options, signal: AbortSignal.timeout(TIMEOUT_MS) });
      retry = response.status >= 500;
      const json = await response.json();
      if (!response.ok) {
        throw new Error('HTTP ' + response.status + ' ' + ((json.error && json.error.message) || ''));
      }
      if (json.status === 'UNKNOWN_ERROR') { // Geocoding API zgłasza tak chwilową awarię
        retry = true;
        throw new Error('UNKNOWN_ERROR');
      }
      return json;
    } catch (err) {
      console.error('Delivery: ' + name + ' error (attempt ' + attempt + '):', err.message);
      if (!retry || attempt === 2) throw unavailable();
    }
  }
}

/* Małe litery, bez polskich znaków; myślniki jako spacje */
function plain(text) {
  return String(text).toLowerCase().replace(/ł/g, 'l').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ').trim();
}

/*
 * Google po cichu przenosi nieznaną ulicę do innego miasta (np. z Goleniowa do Szczecina),
 * dlatego znaleziony adres musi mieć ten sam kod pocztowy albo tę samą miejscowość.
 */
function isSamePlace(result, { zip, city }) {
  const wanted = ' ' + plain(city) + ' ';
  return (result.address_components || []).some((c) => {
    if (c.types.includes('postal_code')) return c.long_name === zip;
    if (!c.types.includes('locality') && !c.types.includes('sublocality')) return false;
    const name = plain(c.long_name);
    return name.length > 1 && wanted.includes(' ' + name + ' ');
  });
}

/* Zwraca identyfikator dokładnie tego budynku, który podał klient */
async function findPlaceId(address) {
  const params = new URLSearchParams({
    address: address.text + ', Polska',
    components: 'country:PL',
    language: 'pl',
    region: 'pl',
    key: process.env.GOOGLE_MAPS_API_KEY,
  });
  const json = await callGoogle('Geocoding API', GEOCODE_URL + '?' + params);
  if (json.status === 'ZERO_RESULTS') throw addressNotFound();
  if (json.status !== 'OK') {
    console.error('Delivery: Geocoding API error:', json.status, json.error_message || '');
    throw unavailable();
  }

  const match = json.results.find((r) =>
    !r.partial_match && r.types.some((t) => PRECISE_TYPES.includes(t)) && isSamePlace(r, address));
  if (!match) throw addressNotFound();
  return match.place_id;
}

async function fetchDistance(address) {
  if (!process.env.GOOGLE_MAPS_API_KEY) {
    console.error('Delivery: GOOGLE_MAPS_API_KEY is not set');
    throw unavailable();
  }

  const placeId = await findPlaceId(address);
  const json = await callGoogle('Routes API', ROUTES_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Goog-Api-Key': process.env.GOOGLE_MAPS_API_KEY,
      'X-Goog-FieldMask': 'routes.distanceMeters,geocodingResults',
    },
    body: JSON.stringify({
      origin: { address: SHOP_ADDRESS },
      destination: { placeId: placeId },
      travelMode: 'DRIVE',
      routingPreference: 'TRAFFIC_UNAWARE',
      regionCode: 'pl',
      languageCode: 'pl',
    }),
  });

  if (!json.geocodingResults || !json.geocodingResults.origin || !json.geocodingResults.origin.placeId) {
    console.error('Delivery: shop address was not found by Google');
    throw unavailable();
  }

  const route = (json.routes || [])[0];
  if (!route) {
    throw new DeliveryError('address_not_found', 422,
      'Nie udało się wyznaczyć trasy do tego adresu. Zadzwoń: ' + SHOP_PHONE + '.');
  }
  return route.distanceMeters || 0; // Google pomija pole, gdy odległość wynosi 0
}

/* Zwraca { address, meters, distance, fee } albo rzuca DeliveryError. */
async function quoteDelivery(input) {
  const address = normalizeAddress(input);
  const meters = await fetchDistance(address);
  const fee = feeForDistance(meters);
  const distance = formatKm(meters);

  if (fee === null) {
    throw new DeliveryError('too_far', 422,
      'Nie przyjmujemy zamówień z dostawą powyżej ' + MAX_KM + ' km od kwiaciarni. Podany adres jest oddalony o ' + distance + '.');
  }
  return { address: address.text, meters, distance, fee };
}

module.exports = { quoteDelivery, feeForDistance, formatKm, DeliveryError };
