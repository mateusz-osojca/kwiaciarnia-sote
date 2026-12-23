/* Buduje fakturę w obowiązującym wzorze FA(3). Ceny w sklepie są brutto, więc VAT liczony jest od sumy brutto każdej stawki. */
const NAMESPACE = 'http://crd.gov.pl/wzor/2025/06/25/13775/';
const RATE_FIELDS = [[23, 1], [8, 2]]; // stawka i numer pól P_13_x / P_14_x, w kolejności ze wzoru

const esc = (v) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;');
const el = (name, value) => '<' + name + '>' + esc(value) + '</' + name + '>';
const money = (grosze) => (grosze / 100).toFixed(2);

/* Data w Polsce jako RRRR-MM-DD */
function warsawDate(date) {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Warsaw' }).format(date);
}

/*
 * invoice: { number, issuedAt, paidAt, buyer: { nip, nazwa, ulica, kod, miasto },
 *            lines: [{ name, quantity, unitGross, gross, vatRate }] } – kwoty w groszach
 */
function buildInvoiceXml(invoice, config) {
  const { seller } = config;
  const { buyer, lines } = invoice;
  const issueDate = warsawDate(invoice.issuedAt);
  const paymentDate = warsawDate(invoice.paidAt);
  const gross = lines.reduce((sum, line) => sum + line.gross, 0);

  const totals = RATE_FIELDS.map(([rate, field]) => {
    const rateLines = lines.filter((line) => line.vatRate === rate);
    if (!rateLines.length) return '';
    const rateGross = rateLines.reduce((sum, line) => sum + line.gross, 0);
    const vat = Math.round(rateGross * rate / (100 + rate));
    return el('P_13_' + field, money(rateGross - vat)) + el('P_14_' + field, money(vat));
  }).join('');

  const rows = lines.map((line, i) => '<FaWiersz>' +
    el('NrWierszaFa', i + 1) +
    el('P_7', line.name) +
    el('P_8A', 'szt.') +
    el('P_8B', line.quantity) +
    el('P_9B', money(line.unitGross)) +
    el('P_11A', money(line.gross)) +
    el('P_12', line.vatRate) +
    '</FaWiersz>').join('');

  return '<?xml version="1.0" encoding="UTF-8"?>' +
    '<Faktura xmlns="' + NAMESPACE + '">' +
    '<Naglowek>' +
      '<KodFormularza kodSystemowy="FA (3)" wersjaSchemy="1-0E">FA</KodFormularza>' +
      el('WariantFormularza', 3) +
      el('DataWytworzeniaFa', invoice.issuedAt.toISOString().replace(/\.\d+Z$/, 'Z')) +
      el('SystemInfo', 'kwiaciarniasote.pl') +
    '</Naglowek>' +
    '<Podmiot1>' +
      '<DaneIdentyfikacyjne>' + el('NIP', seller.nip) + el('Nazwa', seller.name) + '</DaneIdentyfikacyjne>' +
      '<Adres>' + el('KodKraju', 'PL') + el('AdresL1', seller.address1) + el('AdresL2', seller.address2) + '</Adres>' +
    '</Podmiot1>' +
    '<Podmiot2>' +
      '<DaneIdentyfikacyjne>' + el('NIP', buyer.nip) + el('Nazwa', buyer.nazwa) + '</DaneIdentyfikacyjne>' +
      '<Adres>' + el('KodKraju', 'PL') + el('AdresL1', buyer.ulica) + el('AdresL2', buyer.kod + ' ' + buyer.miasto) + '</Adres>' +
      el('JST', 2) + el('GV', 2) +
    '</Podmiot2>' +
    '<Fa>' +
      el('KodWaluty', 'PLN') +
      el('P_1', issueDate) +
      el('P_2', invoice.number) +
      (paymentDate !== issueDate ? el('P_6', paymentDate) : '') +
      totals +
      el('P_15', money(gross)) +
      '<Adnotacje>' +
        el('P_16', 2) + el('P_17', 2) + el('P_18', 2) + el('P_18A', 2) +
        '<Zwolnienie>' + el('P_19N', 1) + '</Zwolnienie>' +
        '<NoweSrodkiTransportu>' + el('P_22N', 1) + '</NoweSrodkiTransportu>' +
        el('P_23', 2) +
        '<PMarzy>' + el('P_PMarzyN', 1) + '</PMarzy>' +
      '</Adnotacje>' +
      el('RodzajFaktury', 'VAT') +
      rows +
      '<Platnosc>' + el('Zaplacono', 1) + el('DataZaplaty', paymentDate) +
        el('PlatnoscInna', 1) + el('OpisPlatnosci', 'Płatność online (Stripe)') + '</Platnosc>' +
    '</Fa>' +
    '</Faktura>';
}

module.exports = { buildInvoiceXml, warsawDate };
