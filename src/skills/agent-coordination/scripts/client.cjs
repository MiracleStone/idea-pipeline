#!/usr/bin/env node
'use strict';
const fs = require('node:fs');

function parse(argv) {
  let session = process.env.NOMI_AGENT_SESSION_FILE;
  let explicitSession = false;
  const args = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--session') {
      if (explicitSession) throw new Error('Session option supplied more than once');
      if (!argv[i + 1] || argv[i + 1].startsWith('--')) throw new Error('Missing session file');
      session = argv[++i];
      explicitSession = true;
    } else args.push(argv[i]);
  }
  if (!session) throw new Error('Session file required');
  const command = args.shift();
  let body;
  if (command === 'status' && args.length === 0) body = {};
  else if (command === 'inbox' && (args.length === 0 || (args.length === 2 && args[0] === '--after' && /^\d+$/.test(args[1])))) {
    const after = args.length ? Number(args[1]) : 0;
    if (!Number.isSafeInteger(after)) throw new Error('Invalid inbox cursor');
    body = { after };
  } else if (command === 'send' && (args.length === 2 || (args.length === 4 && args[2] === '--key')) && args[0].trim() && args[1].trim() && (args.length === 2 || args[3].trim())) {
    body = { to: args[0], body: args[1], ...(args.length === 4 ? { idempotencyKey: args[3] } : {}) };
  } else throw new Error('Usage: [--session file] send <to> <body> [--key key] | inbox [--after N] | status');
  return { session, command, body };
}

async function main() {
  const { session, command, body } = parse(process.argv.slice(2));
  let credentials;
  try { credentials = JSON.parse(fs.readFileSync(session, 'utf8')); }
  catch { throw new Error('Unable to read valid session JSON'); }
  if (!credentials || typeof credentials !== 'object' || Array.isArray(credentials) ||
      typeof credentials.endpoint !== 'string' || typeof credentials.token !== 'string' || !credentials.token.trim() || /[\r\n]/.test(credentials.token) ||
      typeof credentials.taskId !== 'string' || !credentials.taskId.trim() || !Number.isSafeInteger(credentials.attempt) || credentials.attempt < 1) throw new Error('Invalid session fields');
  let endpoint;
  try { endpoint = new URL(credentials.endpoint); } catch { throw new Error('Invalid scheduler endpoint'); }
  if (endpoint.protocol !== 'http:' || !['127.0.0.1', '[::1]', 'localhost'].includes(endpoint.hostname) || !endpoint.port || endpoint.username || endpoint.password || endpoint.search || endpoint.hash || endpoint.pathname !== '/') throw new Error('Scheduler endpoint must be a loopback HTTP origin with a port');
  let response;
  try {
    response = await fetch(new URL(`/v1/${command}`, endpoint), {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { Authorization: `Bearer ${credentials.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch { throw new Error('Scheduler request failed or timed out'); }
  if (!response.ok) throw new Error(`Scheduler returned HTTP ${response.status}`);
  let result;
  try { result = await response.json(); } catch { throw new Error('Scheduler returned invalid JSON'); }
  process.stdout.write(`${JSON.stringify(result)}\n`);
}
main().catch(error => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
