import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import type { Socket } from 'node:net';
import { WorkflowConflictError, type WorkflowPlan } from '@nomi-ai/workflow';
import { FileWorkflowStore } from '@nomi-ai/workflow/node';
import { saveWorkflowReview, approveWorkflowReview } from '../goal/workflowReview';
import { readGoalNodeArtifact } from '../observability/goalNodeOutput';
import { createConversationProjector } from '../observability/conversationProjection';
import { readConsoleRun, readConsoleNodeOutput, readConsoleWorkflowSource } from './readRun';

export interface WorkflowConsoleOptions { storeRoot: string; runId: string; port?: number; pollMs?: number; signal?: AbortSignal; compileWorkflow?: (yaml: string) => Promise<WorkflowPlan> }
export interface WorkflowConsole { url: string; endpoint: string; close(): Promise<void> }
class ConsoleError extends Error { constructor(readonly status: number, message: string) { super(message); } }

function assetsDirectory(): string {
  for (const directory of [path.join(__dirname, 'assets'), path.join(__dirname, 'console', 'assets')]) {
    if (fs.existsSync(path.join(directory, 'index.html'))) return directory;
  }
  throw new Error('Workflow console assets are missing; rebuild the idea-pipeline package');
}
function integer(value: string | null, fallback: number, maximum: number): number {
  if (value === null) return fallback;
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) > maximum) throw new ConsoleError(400, 'Invalid output cursor or page size');
  return Number(value);
}
function pause(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const aborted = () => { clearTimeout(timer); signal.removeEventListener('abort', aborted); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', aborted); resolve(); }, ms);
    signal.addEventListener('abort', aborted, { once: true });
  });
}

/** A fixed-run read-only viewer. Browser requests never choose a host path or worker session. */
export async function startWorkflowConsole(options: WorkflowConsoleOptions): Promise<WorkflowConsole> {
  const port = options.port ?? 0, pollMs = options.pollMs ?? 500;
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535 || !Number.isSafeInteger(pollMs) || pollMs < 50 || pollMs > 10000) throw new Error('Invalid console listener options');
  options.signal?.throwIfAborted();
  // Validate an existing immutable plan before binding. Reading a missing store must not create it.
  await readConsoleRun(options);
  const assets = assetsDirectory(), token = randomBytes(32).toString('hex'), stopping = new AbortController(), sockets = new Set<Socket>();
  let endpoint = '', closing: Promise<void> | undefined;
  const server = http.createServer(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; object-src 'none'");
    const json = (status: number, value: unknown) => { response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }); response.end(JSON.stringify(value)); };
    try {
      const writable = (request.method === 'PUT' && request.url === '/api/workflow-source') || (request.method === 'POST' && request.url === '/api/workflow-approval');
      if (request.method !== 'GET' && !writable) throw new ConsoleError(405, 'This console route is read-only');
      const host = request.headers.host;
      const actualPort = new URL(endpoint).port;
      if (host !== `127.0.0.1:${actualPort}` && host !== `localhost:${actualPort}`) throw new ConsoleError(403, 'Invalid console host');
      if (request.headers.origin !== undefined && request.headers.origin !== `http://${host}`) throw new ConsoleError(403, 'Cross-origin console access is forbidden');
      const url = new URL(request.url ?? '/', endpoint);
      const staticFiles: Record<string, [string, string]> = { '/': ['index.html', 'text/html; charset=utf-8'], '/index.html': ['index.html', 'text/html; charset=utf-8'], '/app.js': ['app.js', 'text/javascript; charset=utf-8'], '/styles.css': ['styles.css', 'text/css; charset=utf-8'] };
      const asset = staticFiles[url.pathname];
      if (asset) {
        let content = fs.readFileSync(path.join(assets, asset[0]), 'utf8');
        // The packaged entry is bundled by copy-assets; source-based development uses the same entry.
        if (asset[0] === 'app.js' && !content.includes('window.WorkflowToolView =')) {
          content = `${fs.readFileSync(path.join(assets, 'toolPresentation.js'), 'utf8')}\n${content}`;
        }
        response.writeHead(200, { 'Content-Type': asset[1] }); response.end(content); return;
      }
      if (!url.pathname.startsWith('/api/')) throw new ConsoleError(404, 'Unknown console route');
      const authorization = request.headers.authorization;
      const supplied = Buffer.from(authorization?.startsWith('Bearer ') ? authorization.slice(7) : '');
      const expected = Buffer.from(token);
      if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) throw new ConsoleError(401, 'Console access token required');
      const allowed = ['/api/run', '/api/workflow-source', '/api/workflow-approval'].includes(url.pathname) ? [] : url.pathname === '/api/node-artifact' ? ['node', 'ref', 'path'] : ['node', 'ref', 'after', 'limit'];
      if ([...url.searchParams.keys()].some(key => !allowed.includes(key) || url.searchParams.getAll(key).length !== 1)) throw new ConsoleError(400, 'Invalid console query');
      const workflowSource = async () => {
        const view = await readConsoleWorkflowSource(options);
        view.canSave = !!options.compileWorkflow && !!view.review && ['ready', 'awaiting-approval', 'approved'].includes(view.review.state);
        return view;
      };
      if (writable) {
        if (request.headers['content-type']?.split(';')[0] !== 'application/json') throw new ConsoleError(415, 'Workflow actions require JSON');
        let length = 0; const chunks: Buffer[] = [];
        for await (const chunk of request) { length += chunk.length; if (length > 2 * 1024 * 1024 + 4096) throw new ConsoleError(413, 'Workflow action exceeds size limit'); chunks.push(chunk); }
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        if (!body || typeof body !== 'object' || Array.isArray(body) || !Number.isSafeInteger(body.expectedRevision) || Number(body.expectedRevision) < 0) throw new ConsoleError(400, 'Invalid workflow revision');
        const store = new FileWorkflowStore(options.storeRoot);
        if (url.pathname === '/api/workflow-source') {
          if (!options.compileWorkflow) throw new ConsoleError(409, 'Source editing requires the active execution console');
          if (Object.keys(body).some(key => !['expectedRevision', 'yaml'].includes(key)) || typeof body.yaml !== 'string') throw new ConsoleError(400, 'Invalid workflow source action');
          await saveWorkflowReview({ store, runId: options.runId, expectedRevision: Number(body.expectedRevision), yaml: body.yaml, compile: options.compileWorkflow });
        } else {
          if (Object.keys(body).some(key => !['expectedRevision', 'sourceHash', 'planHash', 'decision'].includes(key)) || body.decision !== 'approve'
            || typeof body.sourceHash !== 'string' || typeof body.planHash !== 'string') throw new ConsoleError(400, 'Explicit approval of this workflow revision is required');
          await approveWorkflowReview({ store, runId: options.runId, expectedRevision: Number(body.expectedRevision), sourceHash: body.sourceHash, planHash: body.planHash });
        }
        json(200, await workflowSource()); return;
      }
      if (url.pathname === '/api/workflow-source') { json(200, await workflowSource()); return; }
      if (url.pathname === '/api/run') { json(200, await readConsoleRun(options)); return; }
      if (!['/api/node-output', '/api/node-artifact', '/api/stream'].includes(url.pathname)) throw new ConsoleError(404, 'Unknown console route');
      const nodePath = url.searchParams.get('node'), ref = url.searchParams.get('ref') ?? undefined;
      if (!nodePath || nodePath.length > 4096 || (ref !== undefined && !/^o-[a-f0-9]{16}\.jsonl$/.test(ref))) throw new ConsoleError(400, 'Invalid node or attempt selection');
      const selection = { storeRoot: options.storeRoot, runId: options.runId, nodePath, ref };
      if (url.pathname === '/api/node-artifact') {
        const artifactPath = url.searchParams.get('path'); if (!artifactPath) throw new ConsoleError(400, 'An artifact path is required');
        json(200, await readGoalNodeArtifact({ ...selection, artifactPath })); return;
      }
      const afterSequence = integer(url.searchParams.get('after'), 0, Number.MAX_SAFE_INTEGER), limit = integer(url.searchParams.get('limit'), 1000, 1000);
      if (limit < 1) throw new ConsoleError(400, 'Invalid page size');
      const initial = await readConsoleNodeOutput({ ...selection, afterSequence, limit });
      if (url.pathname === '/api/node-output') { json(200, initial); return; }
      if (!initial.output) { json(200, initial); return; }
      const selected = initial.attempts.find(attempt => attempt.ref === (ref ?? initial.attempts.at(-1)?.ref));
      if (!selected) throw new ConsoleError(400, 'Attempt is not recorded for this node');
      const projector = createConversationProjector({ agent: selected.agent, invocationId: initial.output.identity.invocationId });
      // Restore parser buffers and item identities on reconnect, independently of the client's raw cursor.
      let restored = 0;
      while (restored < afterSequence) {
        const history = await readConsoleNodeOutput({ ...selection, ref: selected.ref, afterSequence: restored, limit: Math.min(1000, afterSequence - restored) });
        if (!history.output || history.output.nextSequence <= restored) throw new ConsoleError(409, 'Output changed while reconnecting');
        projector.push(history.output.entries); restored = history.output.nextSequence;
      }
      response.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'X-Accel-Buffering': 'no' }); response.flushHeaders();
      const disconnected = new AbortController(), signal = AbortSignal.any([stopping.signal, disconnected.signal]);
      response.once('close', () => disconnected.abort(new Error('Console client disconnected')));
      let cursor = afterSequence, page = initial.output, firstPacket = true;
      for (;;) {
        signal.throwIfAborted();
        if (firstPacket || page.entries.length || (page.complete && !page.hasMore)) {
          projector.push(page.entries);
          const conversation = page.complete && !page.hasMore ? projector.finish() : projector.items();
          const packet = { type: 'output', nodePath, ref: selected.ref, output: page, conversation };
          if (!response.write(`${JSON.stringify(packet)}\n`)) await once(response, 'drain', { signal });
          firstPacket = false;
        }
        cursor = page.nextSequence;
        if (page.complete && !page.hasMore) { response.end(); return; }
        if (!page.hasMore) {
          const snapshot = await readConsoleRun(options), node = snapshot.nodes.find(item => item.path === nodePath);
          const latest = snapshot.events.findLast(event => event.nodePath === nodePath && event.type === 'capability_event' && event.data?.type === 'agent.output.opened');
          if (node && (['completed', 'failed', 'cancelled', 'skipped'].includes(node.state) || node.attempt > selected.attempt || (typeof latest?.data?.ref === 'string' && latest.data.ref !== selected.ref))) {
            // The footer can arrive between the previous journal read and the terminal run write.
            const tail = await readConsoleNodeOutput({ ...selection, ref: selected.ref, afterSequence: cursor, limit });
            if (tail.output && (tail.output.entries.length || tail.output.complete)) { page = tail.output; continue; }
            response.end(`${JSON.stringify({ type: 'stream-ended', nodePath, ref: selected.ref, complete: false, reason: 'capture-incomplete' })}\n`); return;
          }
        }
        if (!page.hasMore) await pause(pollMs, signal);
        const next = await readConsoleNodeOutput({ ...selection, ref: selected.ref, afterSequence: cursor, limit });
        if (!next.output || next.output.identity.invocationId !== initial.output.identity.invocationId) throw new Error('Output identity changed');
        page = next.output;
      }
    } catch (error) {
      if (response.destroyed || stopping.signal.aborted) return;
      const known = error instanceof ConsoleError;
      if (response.headersSent) { response.end(`${JSON.stringify({ type: 'error', error: 'Output stream is unavailable; reconnect to retry' })}\n`); }
      else json(error instanceof WorkflowConflictError ? 409 : known ? error.status : 400, { error: error instanceof WorkflowConflictError || known || (request.method !== 'GET' && error instanceof Error) ? error.message : 'The requested run, node, source or output record is unavailable' });
    }
  });
  server.headersTimeout = 5000; server.requestTimeout = 10000; server.maxConnections = 64;
  server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', () => { server.removeListener('error', reject); resolve(); }); });
  endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const close = () => closing ??= (async () => {
    stopping.abort(new Error('Workflow console closed')); options.signal?.removeEventListener('abort', aborted);
    for (const socket of sockets) socket.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
  })();
  const aborted = () => { void close(); };
  options.signal?.addEventListener('abort', aborted, { once: true });
  if (options.signal?.aborted) await close();
  return { endpoint, url: `${endpoint}/#${token}`, close };
}
