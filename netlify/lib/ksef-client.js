/* Minimalny klient bezpłatnego API KSeF 2.0: logowanie tokenem, wysyłka jednej faktury, sprawdzenie jej statusu. */
const crypto = require('node:crypto');

const TIMEOUT_MS = 8000;
const POLL_MS = 1000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sha256 = (data) => crypto.createHash('sha256').update(data).digest('base64');

class KsefClient {
  constructor(config, { pollMs = POLL_MS } = {}) {
    this.config = config;
    this.pollMs = pollMs;
  }

  async request(method, path, { bearer, body } = {}) {
    const response = await fetch(this.config.apiUrl + path, {
      method,
      headers: {
        'Accept': 'application/json',
        ...(body && { 'Content-Type': 'application/json' }),
        ...(bearer && { 'Authorization': 'Bearer ' + bearer }),
      },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const text = await response.text();
    if (!response.ok) {
      throw new Error('KSeF ' + method + ' ' + path + ': HTTP ' + response.status + ' ' + text.substring(0, 500));
    }
    return text ? JSON.parse(text) : null;
  }

  async encryptFor(usage, data) {
    if (!this.keys) this.keys = await this.request('GET', '/security/public-key-certificates');
    const now = Date.now();
    const key = this.keys
      .filter((k) => k.usage.includes(usage) && Date.parse(k.validFrom) <= now && now < Date.parse(k.validTo))
      .sort((a, b) => Date.parse(b.validFrom) - Date.parse(a.validFrom))[0];
    if (!key) throw new Error('KSeF: brak ważnego klucza publicznego ' + usage);
    const { publicKey } = new crypto.X509Certificate(Buffer.from(key.certificate, 'base64'));
    const encrypted = crypto.publicEncrypt(
      { key: publicKey, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, data);
    return { value: encrypted.toString('base64'), publicKeyId: key.publicKeyId };
  }

  async login() {
    const challenge = await this.request('POST', '/auth/challenge');
    const token = await this.encryptFor('KsefTokenEncryption',
      Buffer.from(this.config.token + '|' + challenge.timestampMs));
    const auth = await this.request('POST', '/auth/ksef-token', {
      body: {
        challenge: challenge.challenge,
        contextIdentifier: { type: 'Nip', value: this.config.seller.nip },
        encryptedToken: token.value,
        publicKeyId: token.publicKeyId,
      },
    });
    const bearer = auth.authenticationToken.token;
    for (let attempt = 0; attempt < 8; attempt++) {
      const { status } = await this.request('GET', '/auth/rev2/' + auth.referenceNumber, { bearer });
      if (status.code === 200) {
        const tokens = await this.request('POST', '/auth/token/redeem', { bearer });
        this.accessToken = tokens.accessToken.token;
        return;
      }
      if (status.code >= 400) {
        throw new Error('KSeF: logowanie odrzucone: ' + status.code + ' ' + [status.description].concat(status.details || []).join(' '));
      }
      await sleep(this.pollMs);
    }
    throw new Error('KSeF: logowanie trwa zbyt długo');
  }

  async call(method, path, body) {
    if (!this.accessToken) await this.login();
    return this.request(method, path, { bearer: this.accessToken, body });
  }

  /* Zwraca numery potrzebne do sprawdzenia statusu */
  async sendInvoice(xml) {
    const plain = Buffer.from(xml, 'utf8');
    const key = crypto.randomBytes(32);
    const iv = crypto.randomBytes(16);
    const cipher = crypto.createCipheriv('aes-256-cbc', key, iv);
    const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);

    const symmetricKey = await this.encryptFor('SymmetricKeyEncryption', key);
    const session = await this.call('POST', '/sessions/online', {
      formCode: { systemCode: 'FA (3)', schemaVersion: '1-0E', value: 'FA' },
      encryption: {
        encryptedSymmetricKey: symmetricKey.value,
        initializationVector: iv.toString('base64'),
        publicKeyId: symmetricKey.publicKeyId,
      },
    });
    const invoice = await this.call('POST', '/sessions/online/' + session.referenceNumber + '/invoices', {
      invoiceHash: sha256(plain),
      invoiceSize: plain.length,
      encryptedInvoiceHash: sha256(encrypted),
      encryptedInvoiceSize: encrypted.length,
      encryptedInvoiceContent: encrypted.toString('base64'),
    });
    try {
      await this.call('POST', '/sessions/online/' + session.referenceNumber + '/close');
    } catch (err) {
      console.error('KSeF: sesja zamknie się sama po 12 h:', err.message); // faktura jest już przyjęta do przetwarzania
    }
    return { sessionRef: session.referenceNumber, invoiceRef: invoice.referenceNumber };
  }

  /* Czeka na wynik; null oznacza, że KSeF nadal przetwarza fakturę */
  async waitForResult({ sessionRef, invoiceRef }, attempts = 6) {
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (attempt) await sleep(this.pollMs);
      const result = await this.call('GET', '/sessions/' + sessionRef + '/invoices/' + invoiceRef);
      if (result.status.code >= 200) return result;
    }
    return null;
  }
}

module.exports = { KsefClient };
