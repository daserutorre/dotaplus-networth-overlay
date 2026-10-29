'use strict';

/**
 * Diagnostic probe: listens on every port that an installed GSI cfg points at,
 * and reports which ones actually receive data from Dota 2.
 *
 *   node scripts/gsi-probe.js
 *
 * Purpose: distinguish two failure modes that look identical from the app's
 * log -
 *   1. Dota is not sending anything (not in a match)
 *   2. Dota is sending, but to a different endpoint than we listen on
 */

const http = require('node:http');

/** Port -> which cfg file uses it. */
const PORTS = {
  3000: 'dotainfo.cfg',
  3002: 'logitech.cfg',
  31947: 'ancientplus.cfg',
  31111: 'dotaplusfree.cfg',
  49192: 'freedotaplus.cfg',
  32866: 'dotaplus.cfg',
  31234: 'dotaplus_nw.cfg  <-- OUR APP (busy, expect EADDRINUSE)',
};

const seen = new Map();
const servers = [];

const startedAt = Date.now();
const elapsed = () => `${((Date.now() - startedAt) / 1000).toFixed(1)}s`;

function report() {
  console.log('\n=== SUMMARY ===');
  let any = false;
  for (const [port, cfg] of Object.entries(PORTS)) {
    const count = seen.get(Number(port)) || 0;
    if (count > 0) any = true;
    console.log(
      `  port ${String(port).padEnd(6)} ${count > 0 ? `RECEIVED ${count}` : 'nothing  '}  (${cfg})`
    );
  }
  if (!any) {
    console.log('\n  Nothing received on ANY port.');
    console.log('  -> Dota is not sending GSI data at all right now.');
    console.log('  -> Make sure you are inside a match or a hero demo.');
  } else {
    console.log('\n  -> Dota IS sending. Compare which ports got data.');
  }
}

for (const port of Object.keys(PORTS)) {
  const server = http.createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (c) => {
      body += c;
    });
    req.on('end', () => {
      res.writeHead(200);
      res.end('ok');

      const n = (seen.get(Number(port)) || 0) + 1;
      seen.set(Number(port), n);

      if (n === 1) {
        let keys = '(unparseable)';
        let state = '?';
        try {
          const p = JSON.parse(body);
          keys = Object.keys(p).join(',');
          state = (p.map && p.map.game_state) || '?';
        } catch {
          /* ignore */
        }
        console.log(`\n[${elapsed()}] FIRST HIT port ${port}  (${PORTS[port]})`);
        console.log(`         keys: ${keys}`);
        console.log(`         state: ${state}`);
      }
    });
  });

  server.on('error', (err) => {
    console.log(`port ${port}: cannot bind (${err.code}) - ${PORTS[port]}`);
  });

  server.listen(Number(port), '127.0.0.1', () => {
    console.log(`listening on ${port}  (${PORTS[port]})`);
  });

  servers.push(server);
}

console.log('\nWaiting for Dota 2 GSI traffic. Enter a bot match or hero demo.');
console.log('Summary prints in 45 seconds.\n');

setTimeout(() => {
  report();
  servers.forEach((s) => {
    try {
      s.close();
    } catch {
      /* ignore */
    }
  });
  setTimeout(() => process.exit(0), 300);
}, 45000);
