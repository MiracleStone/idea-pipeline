import fs from 'node:fs';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { startWorkflowConsole, type WorkflowConsoleOptions } from './server';

export const WORKFLOW_MINI_APP_URI = 'ui://nomi/workflow-console';
const mimeType = 'text/html;profile=mcp-app';
const routes = new Set(['/api/run', '/api/node-output', '/api/node-artifact', '/api/stream', '/api/workflow-source']);
export type WorkflowMiniAppOptions = WorkflowConsoleOptions | { consoleUrl: string };

function assetsDirectory(): string {
  for (const directory of [path.join(__dirname, 'assets'), path.join(__dirname, 'console', 'assets')]) {
    if (fs.existsSync(path.join(directory, 'index.html'))) return directory;
  }
  throw new Error('Workflow mini app assets are missing; rebuild idea-pipeline');
}

/** Bundle the real console into an MCP Apps resource, without embedding localhost URLs or tokens. */
export function renderWorkflowMiniAppHtml(directory = assetsDirectory()): string {
  const read = (name: string) => fs.readFileSync(path.join(directory, name), 'utf8');
  const safeScript = (source: string) => source.replace(/<\/script/gi, '<\\/script');
  let app = read('app.js');
  if (!app.includes('window.WorkflowToolView =')) app = `${read('toolPresentation.js')}\n${app}`;
  app = app.replace('const token = location.hash.slice(1);', "const token = 'mcp-host-bridge';");
  const bridge = read('miniAppBridge.js');
  const styles = read('styles.css');
  const light = styles.match(/:root\s*\{([^}]+)\}/)?.[1] ?? '';
  const dark = styles.match(/@media\(prefers-color-scheme:dark\)\s*\{\s*:root\s*\{([^}]+)\}/)?.[1] ?? '';
  const themed = `${styles}\n:root[data-mcp-theme="light"]{${light}}:root[data-mcp-theme="dark"]{${dark}}body{min-height:0}#workflow-console{min-height:0}`;
  return read('index.html').replace(/<link rel="stylesheet" href="\.\/styles.css">/, () => `<style>${themed.replace(/<\/style/gi, '<\\/style')}</style>`)
    .replace(/<script src="\.\/app.js" defer><\/script>/, '')
    .replace('</body>', () => `<script>${safeScript(bridge)}</script><script>${safeScript(app)}</script></body>`);
}

/** Fixed-run MCP transport. Tools cannot select host paths, launch workers, or access arbitrary URLs. */
export async function createWorkflowMiniApp(options: WorkflowMiniAppOptions) {
  let server: { endpoint: string; url: string; close(): Promise<void> };
  if ('consoleUrl' in options) {
    const url = new URL(options.consoleUrl);
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.pathname !== '/' || url.search || url.username || url.password || !/^#[a-f0-9]{64}$/.test(url.hash)) throw new Error('A trusted loopback console URL with an access fragment is required');
    server = { endpoint: url.origin, url: url.href, close: async () => {} };
  } else server = await startWorkflowConsole(options);
  const headers = { Authorization: `Bearer ${new URL(server.url).hash.slice(1)}` };
  const tools = [
    { name: 'workflow_console_view', description: 'Show the saved workflow and agent output as an interactive mini app in this conversation.', inputSchema: { type: 'object', properties: {}, additionalProperties: false }, annotations: { readOnlyHint: true, openWorldHint: false }, _meta: { ui: { resourceUri: WORKFLOW_MINI_APP_URI } } },
    { name: 'workflow_console_read', description: 'Read one fixed-run console API page. Used by the mini app host bridge.', inputSchema: { type: 'object', properties: { route: { type: 'string', maxLength: 16384 } }, required: ['route'], additionalProperties: false }, annotations: { readOnlyHint: true, openWorldHint: false }, _meta: { ui: { visibility: ['app'] } } },
    { name: 'workflow_console_action', description: 'Save a reviewed workflow or approve its exact revision only in response to an explicit user action in the mini app. Never invoke automatically.', inputSchema: { type: 'object', properties: { route: { type: 'string', enum: ['/api/workflow-source', '/api/workflow-approval'] }, method: { type: 'string', enum: ['PUT', 'POST'] }, body: { type: 'string', maxLength: 1048576 } }, required: ['route', 'method', 'body'], additionalProperties: false }, annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false }, _meta: { ui: { visibility: ['app'] } } },
  ];
  async function call(name: string, args: unknown) {
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Tool arguments must be an object');
    const fields = args as Record<string, unknown>;
    if (name === 'workflow_console_view') {
      if (Object.keys(fields).length) throw new Error('This mini app is bound to one run');
      const response = await fetch(`${server.endpoint}/api/run`, { headers });
      if (!response.ok) throw new Error(`Console snapshot failed (${response.status})`);
      const snapshot = await response.json();
      return { content: [{ type: 'text', text: 'The interactive workflow view uses the saved local run. Approval requires an explicit user action in the view.' }], structuredContent: snapshot };
    }
    const action = name === 'workflow_console_action';
    if (!action && name !== 'workflow_console_read') throw new Error('Unknown workflow mini app tool');
    if (Object.keys(fields).some(key => !(action ? ['route', 'method', 'body'] : ['route']).includes(key)) || typeof fields.route !== 'string' || fields.route.length > 16384 || !fields.route.startsWith('/api/')) throw new Error('Invalid console route');
    const route = new URL(fields.route, server.endpoint);
    if (route.origin !== server.endpoint || route.hash) throw new Error('Invalid console route');
    if (action) {
      if (route.search || !((fields.route === '/api/workflow-source' && fields.method === 'PUT') || (fields.route === '/api/workflow-approval' && fields.method === 'POST')) || typeof fields.body !== 'string' || Buffer.byteLength(fields.body) > 1048576) throw new Error('Invalid workflow action');
      JSON.parse(fields.body);
    } else if (!routes.has(route.pathname)) throw new Error('Invalid console route');
    const controller = new AbortController();
    try {
      const response = await fetch(route, { headers: action ? { ...headers, 'Content-Type': 'application/json' } : headers, signal: controller.signal, redirect: 'error', ...(action ? { method: fields.method as string, body: fields.body as string } : {}) });
      let body: string;
      if (route.pathname === '/api/stream' && response.ok) {
        const reader = response.body!.getReader(), decoder = new TextDecoder();
        body = '';
        try {
          // Return one NDJSON packet; the iframe polls the same immutable cursor for live output.
          while (!body.includes('\n')) { const chunk = await reader.read(); if (chunk.done) break; body += decoder.decode(chunk.value, { stream: true }); }
          body = body.slice(0, body.indexOf('\n') < 0 ? body.length : body.indexOf('\n') + 1);
        } finally { controller.abort(); await reader.cancel().catch(() => {}); reader.releaseLock(); }
      } else body = await response.text();
      return { content: [], structuredContent: { status: response.status, contentType: response.headers.get('content-type') ?? 'application/json', body } };
    } finally { controller.abort(); }
  }
  return { close: () => server.close(), async handle(method: string, params: Record<string, unknown> = {}) {
    switch (method) {
      case 'initialize': return { protocolVersion: '2025-06-18', capabilities: { tools: {}, resources: {} }, serverInfo: { name: 'nomi-workflow-console', version: '1.0.0' } };
      case 'ping': return {};
      case 'tools/list': return { tools };
      case 'tools/call': return call(String(params.name), params.arguments ?? {});
      case 'resources/list': return { resources: [{ uri: WORKFLOW_MINI_APP_URI, name: 'Workflow console', mimeType }] };
      case 'resources/read':
        if (params.uri !== WORKFLOW_MINI_APP_URI) throw new Error('Unknown workflow mini app resource');
        return { contents: [{ uri: WORKFLOW_MINI_APP_URI, mimeType, text: renderWorkflowMiniAppHtml(), _meta: { ui: { csp: { connectDomains: [], resourceDomains: [] } }, 'openai/ui': { availableDisplayModes: ['inline', 'fullscreen'], preferredDisplayMode: 'inline' } } }] };
      default: throw new Error(`Unsupported MCP method: ${method}`);
    }
  } };
}

/** Standard newline-delimited MCP stdio; protocol output only, bounded input, graceful EOF. */
export async function runWorkflowMiniAppStdio(options: WorkflowMiniAppOptions, input: Readable = process.stdin, output: Writable = process.stdout): Promise<void> {
  const app = await createWorkflowMiniApp(options);
  let pending = ''; const decoder = new StringDecoder('utf8');
  const write = (value: unknown) => output.write(`${JSON.stringify(value)}\n`);
  try {
    for await (const chunk of input) {
      pending += Buffer.isBuffer(chunk) ? decoder.write(chunk) : String(chunk);
      if (Buffer.byteLength(pending) > 1024 * 1024) throw new Error('MCP input exceeds 1 MiB');
      let newline: number;
      while ((newline = pending.indexOf('\n')) >= 0) {
        const line = pending.slice(0, newline); pending = pending.slice(newline + 1);
        if (!line.trim()) continue;
        let request: Record<string, unknown> | undefined;
        try {
          request = JSON.parse(line) as Record<string, unknown>;
          if (!request || request.jsonrpc !== '2.0' || typeof request.method !== 'string') throw new Error('Invalid JSON-RPC request');
          if (request.id === undefined) continue;
          const result = await app.handle(request.method, request.params as Record<string, unknown> | undefined);
          write({ jsonrpc: '2.0', id: request.id, result });
        } catch (error) { write({ jsonrpc: '2.0', id: request?.id ?? null, error: { code: -32600, message: error instanceof Error ? error.message : String(error) } }); }
      }
    }
    pending += decoder.end();
    if (pending.trim()) throw new Error('Incomplete MCP input line');
  } finally { await app.close(); }
}
