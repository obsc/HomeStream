'use strict';
// A small ACME client (the protocol Let's Encrypt uses) that gets a free HTTPS certificate for one name by putting
// a TXT record in its DNS (the "dns-01" check), so no extra ports have to be opened for it. No npm packages: Node's
// crypto signs the requests and builds the certificate request.
const https = require('https');
const crypto = require('crypto');

const LETS_ENCRYPT = 'https://acme-v02.api.letsencrypt.org/directory';
const LETS_ENCRYPT_STAGING = 'https://acme-staging-v02.api.letsencrypt.org/directory';

const b64u = (buf) => Buffer.from(buf).toString('base64url');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- just enough DER to write a certificate request
function derLength(n) {
  if (n < 0x80) return Buffer.from([n]);
  const bytes = [];
  while (n) { bytes.unshift(n & 0xff); n = Math.floor(n / 256); }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
function tlv(tag, ...parts) {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), derLength(body.length), body]);
}
const seq = (...p) => tlv(0x30, ...p);
const set = (...p) => tlv(0x31, ...p);
function oid(dotted) {
  const n = dotted.split('.').map(Number);
  const out = [40 * n[0] + n[1]];
  for (const v of n.slice(2)) {
    const b = [v & 0x7f];
    for (let x = Math.floor(v / 128); x; x = Math.floor(x / 128)) b.unshift(0x80 | (x & 0x7f));
    out.push(...b);
  }
  return tlv(0x06, Buffer.from(out));
}

/** A PKCS#10 certificate request for `domain` (as its common name and its one subjectAltName), DER, base64url. */
function makeCsr(keyPem, domain) {
  const key = crypto.createPrivateKey(keyPem);
  const spki = crypto.createPublicKey(key).export({ type: 'spki', format: 'der' });
  const name = domain.length <= 64 ? seq(set(seq(oid('2.5.4.3'), tlv(0x0c, Buffer.from(domain, 'utf8'))))) : seq();
  const san = seq(oid('2.5.29.17'), tlv(0x04, seq(tlv(0x82, Buffer.from(domain, 'ascii')))));
  const attributes = tlv(0xa0, seq(oid('1.2.840.113549.1.9.14'), set(seq(san))));
  const info = seq(tlv(0x02, Buffer.from([0])), name, spki, attributes);
  const rsa = key.asymmetricKeyType === 'rsa';
  const algorithm = rsa ? seq(oid('1.2.840.113549.1.1.11'), Buffer.from([0x05, 0x00])) : seq(oid('1.2.840.10045.4.3.2'));
  const signature = crypto.sign('sha256', info, key);
  return b64u(seq(info, algorithm, tlv(0x03, Buffer.concat([Buffer.from([0]), signature]))));
}

// ---------------------------------------------------------------- the ACME conversation
class AcmeError extends Error {
  constructor(problem, status) {
    super((problem && problem.detail) || `Let's Encrypt answered ${status}`);
    this.type = problem && problem.type;
    this.status = status;
    this.subproblems = problem && problem.subproblems;
  }
}

class Acme {
  /**
   * @param {object} o
   * @param {string} [o.directory] ACME directory URL (Let's Encrypt by default)
   * @param {string} [o.accountKeyPem] an EC P-256 key; made with newAccountKey() if missing
   * @param {string} [o.accountUrl] known after the first registration
   * @param {string|Buffer} [o.ca] extra CA for the ACME server (tests only)
   */
  constructor(o = {}) {
    this.directoryUrl = o.directory || LETS_ENCRYPT;
    this.accountKey = crypto.createPrivateKey(o.accountKeyPem);
    this.accountUrl = o.accountUrl || null;
    this.ca = o.ca;
    this.log = o.log || (() => {});
    this.dir = null;
    this.nonces = [];
    const jwk = crypto.createPublicKey(this.accountKey).export({ format: 'jwk' });
    this.jwk = { crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y };
    // RFC 7638: the members in alphabetical order, no spaces
    this.thumbprint = b64u(crypto.createHash('sha256').update(JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y })).digest());
  }

  static newAccountKey() {
    return crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  }

  http(url, { method = 'GET', body = null, headers = {} } = {}) {
    return new Promise((resolve, reject) => {
      const u = new URL(url);
      if (u.protocol !== 'https:') { reject(new Error(`ACME address is not HTTPS: ${url}`)); return; }
      const req = https.request(u, {
        method, ca: this.ca, timeout: 30e3,
        headers: { 'User-Agent': 'HomeStream-acme/1.0', ...(body ? { 'Content-Type': 'application/jose+json', 'Content-Length': Buffer.byteLength(body) } : {}), ...headers },
      }, (res) => {
        const chunks = []; let size = 0;
        res.on('data', (c) => { size += c.length; if (size > 2e6) req.destroy(new Error('ACME answer too large')); else chunks.push(c); });
        res.on('end', () => {
          const nonce = res.headers['replay-nonce'];
          if (nonce) this.nonces.push(nonce);
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          if (/json/.test(res.headers['content-type'] || '')) { try { json = JSON.parse(text); } catch { /* not json */ } }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
        res.on('error', reject);
      });
      req.on('timeout', () => req.destroy(new Error(`Let's Encrypt did not answer in time (${u.host})`)));
      req.on('error', reject);
      if (body) req.write(body);
      req.end();
    });
  }

  async directory() {
    if (!this.dir) {
      const r = await this.http(this.directoryUrl);
      if (r.status !== 200 || !r.json || !r.json.newOrder) throw new Error(`Could not read the ACME directory (${r.status})`);
      this.dir = r.json;
    }
    return this.dir;
  }

  async nonce() {
    if (this.nonces.length) return this.nonces.pop();
    const r = await this.http((await this.directory()).newNonce, { method: 'HEAD' });
    if (!r.headers['replay-nonce']) throw new Error('Let\'s Encrypt gave no nonce');
    return this.nonces.pop();
  }

  /** A signed POST (payload undefined = POST-as-GET). Retries a few times when the server says the nonce went stale. */
  async post(url, payload, { useJwk = false } = {}) {
    for (let attempt = 0; ; attempt++) {
      const header = { alg: 'ES256', nonce: await this.nonce(), url, ...(useJwk || !this.accountUrl ? { jwk: this.jwk } : { kid: this.accountUrl }) };
      const protectedB64 = b64u(JSON.stringify(header));
      const payloadB64 = payload === undefined ? '' : b64u(JSON.stringify(payload));
      const signature = crypto.sign('sha256', Buffer.from(`${protectedB64}.${payloadB64}`), { key: this.accountKey, dsaEncoding: 'ieee-p1363' });
      const body = JSON.stringify({ protected: protectedB64, payload: payloadB64, signature: b64u(signature) });
      const r = await this.http(url, { method: 'POST', body });
      if (r.status >= 400) {
        const p = r.json || {};
        if (p.type === 'urn:ietf:params:acme:error:badNonce' && attempt < 4) continue;
        throw new AcmeError(p, r.status);
      }
      return r;
    }
  }

  async register() {
    if (this.accountUrl) return this.accountUrl;
    const r = await this.post((await this.directory()).newAccount, { termsOfServiceAgreed: true }, { useJwk: true });
    this.accountUrl = r.headers.location;
    if (!this.accountUrl) throw new Error('Let\'s Encrypt did not return an account address');
    return this.accountUrl;
  }

  async poll(url, done, { timeoutMs = 180e3, what = 'request' } = {}) {
    const until = Date.now() + timeoutMs;
    for (;;) {
      const r = await this.post(url);
      const obj = r.json || {};
      if (done(obj)) return obj;
      if (obj.status === 'invalid') {
        const ch = (obj.challenges || []).find((c) => c.error);
        throw new AcmeError((ch && ch.error) || obj.error || { detail: `The ${what} failed` }, 400);
      }
      if (Date.now() > until) throw new Error(`Let's Encrypt took too long with the ${what}`);
      const wait = Math.min(10, Math.max(2, Number(r.headers['retry-after']) || 3));
      await sleep(wait * 1000);
    }
  }

  /**
   * Get a certificate for one name.
   * @param {object} o
   * @param {string} o.domain the name (e.g. "example.duckdns.org")
   * @param {string} o.keyPem the certificate's private key
   * @param {(value: string) => Promise<void>} o.setTxt put this value in _acme-challenge.<domain> TXT
   * @param {(value: string) => Promise<void>} [o.waitTxt] wait until the DNS answers with it
   * @param {() => Promise<void>} [o.clearTxt] remove it again
   * @returns {Promise<string>} the certificate chain, PEM
   */
  async issue({ domain, keyPem, setTxt, waitTxt, clearTxt }) {
    await this.register();
    const dir = await this.directory();
    const orderRes = await this.post(dir.newOrder, { identifiers: [{ type: 'dns', value: domain }] });
    const orderUrl = orderRes.headers.location;
    let order = orderRes.json;
    let txtSet = false;
    try {
      for (const authzUrl of order.authorizations) {
        const authz = (await this.post(authzUrl)).json;
        if (authz.status === 'valid') continue;
        const ch = (authz.challenges || []).find((c) => c.type === 'dns-01');
        if (!ch) throw new Error('Let\'s Encrypt offered no DNS check for this name');
        const value = b64u(crypto.createHash('sha256').update(`${ch.token}.${this.thumbprint}`).digest());
        this.log(`Setting the DNS check for ${domain}`);
        await setTxt(value);
        txtSet = true;
        if (waitTxt) await waitTxt(value);
        await this.post(ch.url, {});
        this.log('Waiting for Let\'s Encrypt to check the DNS record');
        await this.poll(authzUrl, (a) => a.status === 'valid', { what: 'DNS check' });
      }
      order = await this.poll(orderUrl, (o) => o.status === 'ready' || o.status === 'valid', { what: 'order' });
      if (order.status === 'ready') {
        await this.post(order.finalize, { csr: makeCsr(keyPem, domain) });
        order = await this.poll(orderUrl, (o) => o.status === 'valid', { what: 'certificate' });
      }
      const cert = await this.post(order.certificate);
      if (!/-----BEGIN CERTIFICATE-----/.test(cert.text)) throw new Error('Let\'s Encrypt sent something that is not a certificate');
      return cert.text;
    } finally {
      if (txtSet && clearTxt) await clearTxt().catch(() => {});
    }
  }
}

module.exports = { Acme, AcmeError, makeCsr, LETS_ENCRYPT, LETS_ENCRYPT_STAGING };
