import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const client = path.resolve(__dirname, '../src/skills/agent-coordination/scripts/client.cjs');
function run(args: string[], session: string) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>(resolve => {
    const child = spawn(process.execPath, [client, ...args], { env: { ...process.env, NOMI_AGENT_SESSION_FILE: session }, windowsHide: true });
    let stdout = '', stderr = '';
    child.stdout.on('data', value => { stdout += value; });
    child.stderr.on('data', value => { stderr += value; });
    child.on('close', code => resolve({ code, stdout, stderr }));
  });
}

test('coordination client sends authenticated commands and rejects unsafe requests', async t => {
  // This exact directory belongs to this test and contains only disposable session fixtures.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nomi-coordination-client-'));
  const session = path.join(root, 'session with spaces.json');
  const requests: { url: string | undefined; auth: string | undefined; body: unknown }[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', value => { body += value; });
    req.on('end', () => {
      requests.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(body) });
      if (req.url === '/v1/send' && JSON.parse(body).to === 'failure') { res.writeHead(403); res.end('secret-fixture-token'); }
      else if (req.url === '/v1/send' && JSON.parse(body).to === 'redirect') { res.writeHead(302, { Location: 'http://example.com/' }); res.end(); }
      else if (req.url === '/v1/send' && JSON.parse(body).to === 'timeout') { /* Abort after the client's fixed timeout. */ }
      else if (req.url === '/v1/send' && JSON.parse(body).to === 'invalid-json') { res.end('broken'); }
      else { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ ok: true, cursor: 3 })); }
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    assert.equal(path.dirname(root), os.tmpdir());
    assert.equal(fs.lstatSync(root).isSymbolicLink(), false);
    fs.rmSync(root, { recursive: true });
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const valid = { endpoint: `http://127.0.0.1:${address.port}`, token: 'secret-fixture-token', taskId: 'worker', attempt: 1 };
  fs.writeFileSync(session, JSON.stringify(valid));
  for (const args of [['send', 'peer', 'message with spaces', '--key', 'reply-1'], ['inbox', '--after', '2'], ['--session', session, 'status']]) {
    const result = await run(args, session);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { ok: true, cursor: 3 });
  }
  assert.deepEqual(requests, [
    { url: '/v1/send', auth: 'Bearer secret-fixture-token', body: { to: 'peer', body: 'message with spaces', idempotencyKey: 'reply-1' } },
    { url: '/v1/inbox', auth: 'Bearer secret-fixture-token', body: { after: 2 } },
    { url: '/v1/status', auth: 'Bearer secret-fixture-token', body: {} },
  ]);
  for (const recipient of ['failure', 'redirect', 'invalid-json', 'timeout']) {
    const result = await run(['send', recipient, 'hello'], session);
    assert.notEqual(result.code, 0);
    assert.ok(result.stderr.length > 0);
    assert.equal((result.stdout + result.stderr).includes(valid.token), false);
  }
  const count = requests.length;
  for (const args of [['status', 'extra'], ['send', 'peer'], ['inbox', '--after', '-1'], ['inbox', '--after', '1.2'], ['inbox', '--after', '9007199254740992'], ['send', 'peer', 'hello', '--key', ''], ['--session'], ['--session', session, '--session', session, 'status']]) {
    assert.notEqual((await run(args, session)).code, 0);
  }
  for (const override of [{ endpoint: 'https://127.0.0.1:4000' }, { endpoint: 'http://example.com:4000' }, { endpoint: 'http://127.0.0.1:4000/path' }, { endpoint: 'http://user:pass@127.0.0.1:4000' }, { token: '' }, { taskId: '' }, { attempt: 0 }, { attempt: '1' }]) {
    fs.writeFileSync(session, JSON.stringify({ ...valid, ...override }));
    assert.notEqual((await run(['status'], session)).code, 0);
  }
  fs.writeFileSync(session, '{');
  assert.notEqual((await run(['status'], session)).code, 0);
  assert.notEqual((await run(['status'], path.join(root, 'missing.json'))).code, 0);
  assert.equal(requests.length, count, 'invalid commands and sessions must never reach the scheduler');
});
