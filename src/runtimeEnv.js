'use strict';

const os = require('os');

const IS_TERMUX =
  process.env.TERMUX_MODE === '1'
    ? true
    : process.env.TERMUX_MODE === '0'
      ? false
      : Boolean(process.env.TERMUX_VERSION || /com\.termux/i.test(process.env.PREFIX || ''));

const RUNTIME_NAME = IS_TERMUX ? 'termux' : 'cloud';

const RUNTIME_DEFAULTS = IS_TERMUX
  ? {
      eclipsiaConcurrency: 8,
      vegaConcurrency: 6,
      vegaLinkConcurrency: 6,
      probeConcurrency: 16,
      maxProbedStreams: 40,
      maxTotalProbeMs: 3500,
    }
  : {
      eclipsiaConcurrency: 4,
      vegaConcurrency: 3,
      vegaLinkConcurrency: 4,
      probeConcurrency: 10,
      maxProbedStreams: 32,
      maxTotalProbeMs: 3200,
    };

function isLoopbackIp(ip) {
  const clean = String(ip || '').trim().toLowerCase();
  return clean === '127.0.0.1' || clean === '::1' || clean === '::ffff:127.0.0.1';
}

function getLanIpv4Addresses() {
  const out = [];
  const ifaces = os.networkInterfaces();
  for (const entries of Object.values(ifaces)) {
    if (!Array.isArray(entries)) continue;
    for (const addr of entries) {
      if (addr && addr.family === 'IPv4' && !addr.internal && addr.address) {
        out.push(addr.address);
      }
    }
  }
  return [...new Set(out)];
}

module.exports = {
  IS_TERMUX,
  RUNTIME_NAME,
  RUNTIME_DEFAULTS,
  isLoopbackIp,
  getLanIpv4Addresses,
};
