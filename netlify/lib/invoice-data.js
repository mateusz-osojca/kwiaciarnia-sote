/* Dane do faktury podane przez klienta w formularzu zamówienia. */
class InvoiceDataError extends Error {}

const clean = (v, max) => String(v || '').replace(/[\u0000-\u001f\u007f-\u009f\ufdd0-\ufdef\ufffe\uffff]/g, ' ')
  .replace(/\s+/g, ' ').trim().substring(0, max);

function isValidNip(nip) {
  if (!/^\d{10}$/.test(nip)) return false;
  const weights = [6, 5, 7, 2, 3, 4, 5, 6, 7];
  const sum = weights.reduce((s, w, i) => s + w * Number(nip[i]), 0);
  return nip !== '0000000000' && sum % 11 === Number(nip[9]);
}

/* Zwraca sprawdzone dane albo null, gdy klient nie chce faktury. */
function parseInvoiceData(input) {
  if (!input) return null;
  const isCompany = input.typ !== 'osoba';
  const data = {
    typ: isCompany ? 'firma' : 'osoba',
    nip: isCompany ? String(input.nip || '').replace(/^\s*PL/i, '').replace(/[\s-]/g, '') : '',
    nazwa: clean(input.nazwa, 300),
    ulica: clean(input.ulica, 200),
    kod: clean(input.kod, 10),
    miasto: clean(input.miasto, 100),
  };
  if (isCompany && !isValidNip(data.nip)) {
    throw new InvoiceDataError('Podaj poprawny NIP do faktury (10 cyfr).');
  }
  if (!data.nazwa || !data.ulica || !data.miasto) {
    throw new InvoiceDataError('Uzupełnij dane do faktury: nazwę i pełny adres.');
  }
  if (!/^\d{2}-\d{3}$/.test(data.kod)) {
    throw new InvoiceDataError('Podaj kod pocztowy do faktury w formacie 00-000.');
  }
  return data;
}

module.exports = { parseInvoiceData, isValidNip, InvoiceDataError };
