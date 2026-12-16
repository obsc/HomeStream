'use strict';
// Opens and closes one port on the home router with UPnP (the way game consoles do it), when the router allows it.
// Only ever touches the one mapping Home Stream made, and never takes over a port another device already uses.
const dgram = require('dgram');
const http = require('http');
const os = require('os');

const SSDP = { address: '239.255.255.250', port: 1900 };
const TARGETS = [
  'urn:schemas-upnp-org:device:InternetGatewayDevice:1',
  'urn:schemas-upnp-org:device:InternetGatewayDevice:2',
  'urn:schemas-upnp-org:service:WANIPConnection:1',
  'urn:schemas-upnp-org:service:WANIPConnection:2',
  'urn:schemas-upnp-org:service:WANPPPConnection:1',
];
// Network adapters that are not the home network (Hyper-V, WSL, VPNs...).
const VIRTUAL = /vEthernet|WSL|Hyper-V|VirtualBox|VMware|Tailscale|ZeroTier|Docker|Loopback|vpn|tap|tun/i;

function isPrivateV4(a) {
  const p = String(a).split('.').map(Number);
  return p.length === 4 && (p[0] === 10 || (p[0] === 192 && p[1] === 168) || (p[0] === 172 && p[1] >= 16 && p[1] <= 31));
}
function isCgnat(a) { const p = String(a).split('.').map(Number); return p[0] === 100 && p[1] >= 64 && p[1] <= 127; }

/** This PC's addresses on real home networks (192.168.x.x and friends), best first. */
function lanAddresses() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const i of list || []) {
      if (i.family !== 'IPv4' || i.internal || !isPrivateV4(i.address)) continue;
      out.push({ address: i.address, name, virtual: VIRTUAL.test(name) });
    }
  }
  return out.sort((a, b) => a.virtual - b.virtual || (b.address.startsWith('192.168.') - a.address.startsWith('192.168.')));
}

/** Ask the network for routers that speak UPnP. Resolves to [{ location, localAddress }]. */
function discover(timeoutMs = 3000) {
  return new Promise((resolve) => {
    const found = new Map();
    const sockets = [];
    const addrs = lanAddresses().filter((a) => !a.virtual);
    if (!addrs.length) { resolve([]); return; }
    for (const { address } of addrs) {
      const s = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      sockets.push(s);
      s.on('error', () => { try { s.close(); } catch { /* */ } });
      s.on('message', (msg, rinfo) => {
        const m = /^location:\s*(\S+)/im.exec(msg.toString('utf8'));
        if (!m || found.has(m[1])) return;
        let u; try { u = new URL(m[1]); } catch { return; }
        // only a router on our own network, over plain HTTP, and the address it gave must be the one that answered
        if (u.protocol !== 'http:' || u.hostname !== rinfo.address || !isPrivateV4(u.hostname)) return;
        found.set(m[1], { location: m[1], localAddress: address });
      });
      s.bind(0, address, () => {
        try { s.setMulticastInterface(address); } catch { /* default interface */ }
        for (const st of TARGETS) {
          const msg = Buffer.from(`M-SEARCH * HTTP/1.1\r\nHOST: ${SSDP.address}:${SSDP.port}\r\nMAN: "ssdp:discover"\r\nMX: 2\r\nST: ${st}\r\n\r\n`);
          s.send(msg, SSDP.port, SSDP.address, () => {});
        }
      });
    }
    setTimeout(() => { for (const s of sockets) { try { s.close(); } catch { /* */ } } resolve([...found.values()]); }, timeoutMs);
  });
}

function httpText(url, { method = 'GET', headers = {}, body = null, timeoutMs = 5000 } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers: { ...headers, ...(body ? { 'Content-Length': Buffer.byteLength(body) } : {}) }, timeout: timeoutMs }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; if (text.length > 512e3) req.destroy(new Error('router answer too large')); });
      res.on('end', () => resolve({ status: res.statusCode, text }));
    });
    req.on('timeout', () => req.destroy(new Error('the router did not answer')));
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

const tag = (xml, name) => { const m = new RegExp(`<(?:\\w+:)?${name}>([\\s\\S]*?)</(?:\\w+:)?${name}>`, 'i').exec(xml); return m ? m[1].trim() : ''; };
const xmlEsc = (s) => String(s).replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c]));
const xmlUnesc = (s) => String(s).replace(/&(lt|gt|amp|apos|quot);/g, (_m, e) => ({ lt: '<', gt: '>', amp: '&', apos: "'", quot: '"' }[e]));

class Gateway {
  constructor({ location, controlURL, serviceType, localAddress, name }) {
    Object.assign(this, { location, controlURL, serviceType, localAddress, name });
  }

  async call(action, args = {}) {
    const body = '<?xml version="1.0"?>\r\n<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body>'
      + `<u:${action} xmlns:u="${xmlEsc(this.serviceType)}">${Object.entries(args).map(([k, v]) => `<${k}>${xmlEsc(v)}</${k}>`).join('')}</u:${action}>`
      + '</s:Body></s:Envelope>\r\n';
    const r = await httpText(this.controlURL, { method: 'POST', body, headers: { 'Content-Type': 'text/xml; charset="utf-8"', SOAPAction: `"${this.serviceType}#${action}"` } });
    if (r.status !== 200) {
      const code = Number(tag(r.text, 'errorCode')) || r.status;
      const err = new Error(`${tag(r.text, 'errorDescription') || 'refused'} (${code})`);
      err.code = code;
      throw err;
    }
    return r.text;
  }

  async externalIp() { return xmlUnesc(tag(await this.call('GetExternalIPAddress'), 'NewExternalIPAddress')); }

  /** The mapping on an outside port, or null: { client, internalPort, description }. */
  async get(externalPort) {
    try {
      const x = await this.call('GetSpecificPortMappingEntry', { NewRemoteHost: '', NewExternalPort: externalPort, NewProtocol: 'TCP' });
      return { client: tag(x, 'NewInternalClient'), internalPort: Number(tag(x, 'NewInternalPort')), description: xmlUnesc(tag(x, 'NewPortMappingDescription')) };
    } catch (e) {
      if (e.code === 714 || e.code === 402 || e.code === 500) return null; // NoSuchEntryInArray (and routers that answer vaguely)
      throw e;
    }
  }

  async add({ externalPort, internalPort, description = 'Home Stream', leaseSeconds = 3600 }) {
    const args = (lease) => ({
      NewRemoteHost: '', NewExternalPort: externalPort, NewProtocol: 'TCP', NewInternalPort: internalPort,
      NewInternalClient: this.localAddress, NewEnabled: 1, NewPortMappingDescription: description, NewLeaseDuration: lease,
    });
    try { await this.call('AddPortMapping', args(leaseSeconds)); return leaseSeconds; } catch (e) {
      if (e.code !== 725 || !leaseSeconds) throw e; // OnlyPermanentLeasesSupported
      await this.call('AddPortMapping', args(0));
      return 0;
    }
  }

  async remove(externalPort) {
    try { await this.call('DeletePortMapping', { NewRemoteHost: '', NewExternalPort: externalPort, NewProtocol: 'TCP' }); } catch (e) { if (e.code !== 714) throw e; }
  }

  toJSON() { return { location: this.location, controlURL: this.controlURL, serviceType: this.serviceType, localAddress: this.localAddress, name: this.name }; }
}

/** Read a router's description and return its WAN connection service. */
async function describe(found) {
  const r = await httpText(found.location);
  if (r.status !== 200) throw new Error(`router description ${r.status}`);
  const base = tag(r.text, 'URLBase') || found.location;
  const name = [tag(r.text, 'manufacturer'), tag(r.text, 'modelName') || tag(r.text, 'friendlyName')].filter(Boolean).join(' ').replace(/\s+/g, ' ').slice(0, 80);
  const services = [];
  const re = /<service>([\s\S]*?)<\/service>/gi;
  const foundHost = (() => { try { return new URL(found.location).hostname; } catch { return ''; } })();
  for (let m; (m = re.exec(r.text));) {
    const type = tag(m[1], 'serviceType');
    if (/^urn:schemas-upnp-org:service:(WANIPConnection|WANPPPConnection):[12]$/i.test(type)) {
      const control = new URL(tag(m[1], 'controlURL'), base);
      if (control.protocol === 'http:' && isPrivateV4(control.hostname) && control.hostname === foundHost) {
        services.push(new Gateway({ location: found.location, controlURL: control.href, serviceType: type, localAddress: found.localAddress, name }));
      }
    }
  }
  return services;
}

/** Find the router and its working WAN service. Throws a readable message when there's none. */
async function findGateway(saved) {
  if (saved && saved.controlURL && saved.localAddress && lanAddresses().some((a) => !a.virtual && a.address === saved.localAddress)) {
    const g = new Gateway(saved);
    try { await g.externalIp(); return g; } catch { /* look again */ }
  }
  const found = await discover();
  if (!found.length) throw new Error('No router answered. Automatic port opening (UPnP) is probably turned off on the router.');
  let lastErr = null;
  for (const f of found) {
    let services = [];
    try { services = await describe(f); } catch (e) { lastErr = e; continue; }
    for (const g of services) {
      try { if (await g.externalIp()) return g; } catch (e) { lastErr = e; }
    }
  }
  throw new Error(`The router answered but would not open ports${lastErr ? ` (${lastErr.message})` : ''}.`);
}

module.exports = { findGateway, discover, lanAddresses, isPrivateV4, isCgnat, Gateway };
