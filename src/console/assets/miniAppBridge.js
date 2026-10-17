'use strict';

(() => {
  let nextId = 0;
  const pending = new Map();
  const theme = value => { if (value === 'light' || value === 'dark') { document.documentElement.dataset.mcpTheme = value; document.documentElement.style.colorScheme = value; } };
  function rpc(method, params, signal) {
    if (signal?.aborted) return Promise.reject(signal.reason);
    return new Promise((resolve, reject) => {
      const id = ++nextId;
      const abort = () => { pending.delete(id); clearTimeout(timer); reject(signal.reason); };
      const timer = setTimeout(() => { pending.delete(id); signal?.removeEventListener('abort', abort); reject(new Error('MCP host bridge timed out')); }, 30000);
      pending.set(id, { resolve, reject, timer, signal, abort });
      signal?.addEventListener('abort', abort, { once: true });
      window.parent.postMessage({ jsonrpc: '2.0', id, method, params }, '*');
    });
  }
  window.addEventListener('message', event => {
    if (event.source !== window.parent || !event.data || event.data.jsonrpc !== '2.0') return;
    const message = event.data, request = pending.get(message.id);
    if (message.method === 'ui/resource-teardown') {
      window.dispatchEvent(new Event('pagehide'));
      window.parent.postMessage({ jsonrpc: '2.0', id: message.id, result: {} }, '*');
      return;
    }
    if (message.method === 'ui/notifications/host-context-changed') theme(message.params?.theme);
    if (request) {
      pending.delete(message.id); clearTimeout(request.timer); request.signal?.removeEventListener('abort', request.abort);
      if (message.error) request.reject(new Error(message.error.message || 'MCP host bridge error'));
      else request.resolve(message.result);
    }
  });
  const ready = rpc('ui/initialize', { protocolVersion: '2026-01-26', appInfo: { name: 'Nomi Workflow Console', version: '1.0.0' }, appCapabilities: { availableDisplayModes: ['inline', 'fullscreen'] } }).then(result => {
    theme(result?.hostContext?.theme);
    window.parent.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/initialized' }, '*');
  });
  // No direct network access: the host invokes the run-bound, app-only MCP read tool.
  const read = async (route, signal, init) => {
    await ready;
    const action = init?.method && init.method !== 'GET';
    const result = await rpc('tools/call', { name: action ? 'workflow_console_action' : 'workflow_console_read', arguments: action ? { route, method: init.method, body: init.body } : { route } }, signal);
    if (result?.isError) throw new Error('Workflow read failed');
    const packet = result?.structuredContent;
    if (!packet || typeof packet.body !== 'string' || !Number.isInteger(packet.status)) throw new Error('Invalid workflow bridge response');
    return packet;
  };
  window.fetch = async (input, init = {}) => {
    if (typeof input !== 'string' || !input.startsWith('/api/')) throw new Error('Mini app only accesses its fixed workflow');
    const action = init.method && init.method !== 'GET';
    if (action && !((input === '/api/workflow-source' && init.method === 'PUT') || (input === '/api/workflow-approval' && init.method === 'POST'))) throw new Error('Invalid workflow action');
    const route = new URL(input, 'https://workflow.invalid'), first = await read(input, init.signal, init);
    if (route.pathname !== '/api/stream' || first.status !== 200) return new Response(first.body, { status: first.status, headers: { 'Content-Type': first.contentType } });
    let cancelled = false, packet = first;
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      async pull(controller) {
        try {
          if (cancelled || init.signal?.aborted) { controller.close(); return; }
          if (packet === null) { await new Promise(resolve => setTimeout(resolve, 500)); packet = await read(route.pathname + route.search, init.signal); }
          if (cancelled) return;
          if (packet.status !== 200) throw new Error('Workflow output stream failed');
          controller.enqueue(encoder.encode(packet.body));
          const data = JSON.parse(packet.body.trim());
          if (data.output) route.searchParams.set('after', String(data.output.nextSequence));
          if (data.type === 'stream-ended' || (data.output?.complete && !data.output?.hasMore) || !data.output) controller.close();
          else packet = null;
        } catch (error) { if (!cancelled) controller.error(error); }
      },
      cancel() { cancelled = true; },
    });
    return new Response(stream, { status: 200, headers: { 'Content-Type': first.contentType } });
  };
  if (window.ResizeObserver) new ResizeObserver(() => {
    window.parent.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/size-changed', params: { height: document.documentElement.scrollHeight } }, '*');
  }).observe(document.body);
})();
