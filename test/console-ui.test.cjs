'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const assets = path.resolve(__dirname, '../src/console/assets');
const html = fs.readFileSync(path.join(assets, 'index.html'), 'utf8');
const script = fs.readFileSync(path.join(assets, 'toolPresentation.js'), 'utf8') + '\n' + fs.readFileSync(path.join(assets, 'app.js'), 'utf8');
const waitFor = async predicate => { for (let i = 0; i < 100; i++) { if (predicate()) return; await new Promise(resolve => setTimeout(resolve, 20)); } throw new Error('UI fixture timed out'); };

async function markdownFixture(t, rawText = '**raw original** with `slug.json`\n') {
  const snapshot = { kind: 'goal', runId: 'markdown-run', title: 'Markdown output', rootWorkflow: 'workflow', runStatus: 'running', nodes: [{ path: 'slug', title: 'Slug', type: 'code', agent: 'codex', dependencies: [], state: 'running', attempt: 1 }], events: [], messages: [] };
  const output = { identity: { runId: snapshot.runId, nodePath: 'slug', attempt: 1, invocationId: 'markdown-call' }, entries: [{ sequence: 1, time: 1000, event: { type: 'transport.stdout', text: rawText } }], nextSequence: 1, complete: false, hasMore: false, totalEntries: 1 };
  const dom = new JSDOM(html, { url: 'http://127.0.0.1:12345/#fixture', runScripts: 'outside-only', pretendToBeVisual: true });
  t.after(() => { dom.window.dispatchEvent(new dom.window.Event('pagehide')); dom.window.close(); });
  dom.window.TextDecoder = TextDecoder; dom.window.scrollTo = () => {}; dom.window.HTMLElement.prototype.scrollIntoView = () => {};
  Object.defineProperty(dom.window.document.documentElement, 'scrollHeight', { configurable: true, value: 10000 });
  let stream;
  dom.window.fetch = async (route, options) => {
    const url = new URL(route, dom.window.location.origin);
    if (url.pathname === '/api/run') return new Response(JSON.stringify(snapshot));
    if (url.pathname === '/api/node-output') return new Response(JSON.stringify({ nodePath: 'slug', attempts: [{ attempt: 1, ref: 'markdown-ref', agent: 'codex', openedAt: 1000 }], output }));
    if (url.pathname === '/api/stream') return new Response(new ReadableStream({ start(controller) {
      stream = controller;
      options.signal.addEventListener('abort', () => { try { controller.close(); } catch { /* Already closed. */ } });
    } }));
    throw new Error(`Unexpected route ${route}`);
  };
  dom.window.eval(script);
  await waitFor(() => stream);
  return { document: dom.window.document, window: dom.window, write: conversation => stream.enqueue(new TextEncoder().encode(JSON.stringify({ type: 'output', nodePath: 'slug', ref: 'markdown-ref', output, conversation }) + '\n')) };
}

test('tool cards show concrete command and bounded result summaries while readable Trace preserves full output', async t => {
  const command = '"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -Command "Get-Content -LiteralPath request.json -Raw"';
  const output = JSON.stringify({ task: 'private fixture parameters', lines: 'x'.repeat(20000), final: 'FULL_OUTPUT_END' });
  const cases = [
    { name: command, action: '读取任务要求', status: 'completed' },
    { name: 'bash', input: { command: 'rg --files --hidden -g "!.git/**"' }, action: '扫描工作目录', status: 'running' },
    { name: 'read_file', input: { file_path: '/tmp/input.json' }, action: '读取测试输入', status: 'completed' },
    { name: 'powershell.exe -Command "Get-ChildItem -LiteralPath request.json"', action: '检查文件信息', status: 'failed' },
    { name: 'exec', input: { command: 'Get-Command node,python' }, action: '检查运行环境', status: 'completed' },
    { name: 'bash', input: { command: 'node /trusted/client.cjs send peer "message body" --key test-key' }, action: '发送协作消息', status: 'completed' },
    { name: 'exec', input: { command: 'Get-Content request.json; Remove-Item other.txt' }, action: '执行命令', status: 'cancelled' },
    { name: 'mcp__custom__lookup', input: { argument: 'private fixture parameters' }, action: '调用 MCP 工具', status: 'completed' },
    { name: 'unknown_provider_tool', input: { argument: 'private fixture parameters' }, action: '调用工具', status: 'completed' },
  ];
  const tools = cases.map((item, index) => ({ ...item, id: `tool-${index}`, kind: 'tool', output, sequence: index + 1, updatedSequence: index + 1, traceSequences: [1] }));
  const raw = JSON.stringify({ command, parameters: tools.map(tool => tool.input), output }) + '\n';
  const fixture = await markdownFixture(t, raw), d = fixture.document;
  fixture.write(tools);
  await waitFor(() => d.querySelectorAll('.tool-compact').length === tools.length);
  cases.forEach((item, index) => {
    const button = d.querySelector(`[data-item-trace="tool-${index}"]`);
    const info = fixture.window.WorkflowToolView.describe(tools[index]);
    assert.equal(button.querySelector('.tool-target').textContent, info.title);
    assert.equal(button.querySelector('.tool-preview code').textContent, info.commandPreview);
    assert.equal(button.querySelector('.tool-result-text').textContent, info.summary);
    assert(button.textContent.length < 700, 'long output stays bounded on the card');
    assert.equal(button.textContent.includes('powershell.exe'), false);
    assert.equal(button.textContent.includes('FULL_OUTPUT_END'), false);
    assert.equal(button.getAttribute('aria-label').includes('private fixture parameters'), false);
  });
  const button = d.querySelector('[data-item-trace="tool-1"]'); button.focus();
  fixture.write(tools.map(tool => tool.id === 'tool-1' ? { ...tool, status: 'completed', updatedSequence: 20 } : tool));
  await waitFor(() => button.querySelector('.tool-state').textContent.includes('已完成'));
  assert.equal(d.querySelector('[data-item-trace="tool-1"]'), button); assert.equal(d.activeElement, button);
  button.click();
  assert.equal(d.querySelector('[data-output-view="trace"]').getAttribute('aria-selected'), 'true');
  const detail = d.querySelector('.tool-trace[data-tool="tool-1"]');
  assert.equal(detail.open, true); assert.equal(d.activeElement, detail.querySelector('summary'));
  assert.match(detail.querySelector('[data-section="command"]').textContent, /rg --files/);
  assert.match(detail.querySelector('[data-section="output"]').textContent, /FULL_OUTPUT_END/);
  assert.match(detail.querySelector('[data-section="output"]').textContent, new RegExp('x'.repeat(20000)));
  assert.equal(d.getElementById('raw-trace').open, false);
  const rawDetail = d.querySelector('.trace-entry[data-sequence="1"]');
  assert.equal(rawDetail.querySelector('.raw-text').textContent, raw);
});

test('conversation renders the real slug Markdown and keeps raw trace and untrusted HTML literal', async t => {
  const fixture = await markdownFixture(t), d = fixture.document;
  const slug = 'Completed the assigned `slug` task.\n\n- Wrote `slug.json` with the exact content `{"kind":"slug","input":"Hello Workflow Console","result":"hello-workflow-console"}`.\n- Coordinator `status` exited successfully.\n- Sent the message and returned sequence **2**.\n- Read the inbox exactly once.\n- Wrote `.nomi-task-result.json` with `verified: true`.\n\nOnly `slug.json` and the reserved task report were written.';
  const formatting = '# Heading\n\n> Quoted **bold**\n\n3. Outer\n   - Nested *italic* and ~~removed~~\n\n```json\n{"literal":"**not bold**", "html":"<script>unsafe()</script>"}\n```\n\n``literal `tick` **code**`` and \\*escaped\\*\n\n[Docs](https://example.com/docs) [bad](javascript:alert(1)) [data](data:text/html,evil) [file](file:///C:/secret) [relative](//evil.example) [creds](https://user:secret@example.com) ![image](https://example.com/a.png)\n\n<img src=x onerror=unsafe()> <script>unsafe()</script>';
  fixture.write([{ id: 'slug-answer', kind: 'text', text: slug, sequence: 1, updatedSequence: 1 }, { id: 'formatting', kind: 'thinking', text: formatting, sequence: 2, updatedSequence: 2 }]);
  await waitFor(() => d.querySelector('[data-item="slug-answer"] strong'));
  const answer = d.querySelector('[data-item="slug-answer"] .markdown-body');
  assert.equal(answer.querySelectorAll('ul > li').length, 5);
  assert.equal(answer.querySelector('strong').textContent, '2');
  assert([...answer.querySelectorAll('code')].some(code => code.textContent === 'slug.json'));
  assert([...answer.querySelectorAll('code')].some(code => code.textContent === '{"kind":"slug","input":"Hello Workflow Console","result":"hello-workflow-console"}'));
  assert.equal(answer.textContent.includes('**2**'), false);
  const formatted = d.querySelector('[data-item="formatting"] .markdown-body');
  assert.equal(formatted.querySelector('h1').textContent, 'Heading');
  assert.equal(formatted.querySelector('blockquote strong').textContent, 'bold');
  assert.equal(formatted.querySelector('ol').start, 3);
  assert(formatted.querySelector('ol li ul li em'));
  assert.equal(formatted.querySelector('del').textContent, 'removed');
  assert.match(formatted.querySelector('pre code').textContent, /\*\*not bold\*\*/);
  assert.equal(formatted.querySelector('pre strong'), null);
  assert([...formatted.querySelectorAll('code')].some(code => code.textContent === 'literal `tick` **code**'));
  const anchors = [...formatted.querySelectorAll('a')];
  assert.equal(anchors.length, 1); assert.equal(anchors[0].href, 'https://example.com/docs');
  assert.equal(anchors[0].rel, 'noopener noreferrer');
  assert.equal(formatted.querySelector('img,script,iframe,svg'), null);
  assert.match(formatted.textContent, /<img src=x onerror=unsafe\(\)>/);
  assert.equal(d.querySelector('.raw-text').textContent, '**raw original** with `slug.json`\n');
});

test('Markdown streaming reconciles syntax while preserving messages, thinking expansion and focused tools', async t => {
  const fixture = await markdownFixture(t), d = fixture.document;
  const thought = { id: 'thought', kind: 'thinking', text: 'Initial `code`', sequence: 1, updatedSequence: 1 };
  const tool = { id: 'tool', kind: 'tool', name: 'exec', status: 'running', traceSequences: [1], sequence: 2, updatedSequence: 2 };
  const partial = { id: 'answer', kind: 'text', text: '**Com', sequence: 3, updatedSequence: 3 };
  fixture.write([thought, tool, partial]);
  await waitFor(() => d.querySelector('[data-item="answer"]'));
  const answer = d.querySelector('[data-item="answer"]'), thinking = d.querySelector('[data-item="thought"]');
  const stableCode = thinking.querySelector('code'), button = d.querySelector('[data-item-trace="tool"]');
  thinking.open = true; button.focus();
  assert.equal(answer.querySelector('strong'), null);
  assert.equal(answer.querySelector('.item-text').textContent, '**Com');
  fixture.write([thought, { ...tool, status: 'completed', updatedSequence: 4 }, { ...partial, text: '**Completed**\n\n```json\n{"text":"**literal**"}', updatedSequence: 4 }]);
  await waitFor(() => answer.querySelector('strong'));
  assert.equal(d.querySelector('[data-item="answer"]'), answer);
  assert.equal(d.querySelector('[data-item="thought"]'), thinking); assert.equal(thinking.open, true);
  assert.equal(thinking.querySelector('code'), stableCode, 'unchanged Markdown retains its DOM');
  assert.equal(d.activeElement, button); assert.equal(d.querySelectorAll('[data-item="answer"]').length, 1);
  assert.equal(answer.querySelector('strong').textContent, 'Completed');
  assert.equal(answer.querySelector('pre code').textContent, '{"text":"**literal**"}');
  const finalText = '**Completed**\n\n```json\n{"text":"**literal**"}\n```\n\n[Docs](https://example.com/docs)';
  fixture.write([thought, tool, { ...partial, text: finalText, updatedSequence: 5 }]);
  await waitFor(() => answer.querySelector('a'));
  const anchor = answer.querySelector('a'); anchor.focus();
  fixture.write([thought, tool, { ...partial, text: finalText + '\n\nFurther output', updatedSequence: 6 }]);
  await waitFor(() => answer.textContent.includes('Further output'));
  assert.equal(d.activeElement.href, anchor.href, 'updated Markdown restores the reader link focus');
  assert.equal(fixture.window.scrollY, 0, 'reading earlier output does not jump to the bottom');
});

test('planning output is visible before a validated workflow and selection survives the task graph arriving', async t => {
  const planner = { path: '@planner', title: '规划 Agent', type: 'planning', agent: 'codex', model: 'test-model', dependencies: [], state: 'running', attempt: 1 };
  let snapshot = { kind: 'goal', runId: 'planning-run', title: 'Plan a goal', planId: '', rootWorkflow: '', runStatus: 'planning', nodes: [planner], events: [], messages: [] };
  const output = { identity: { runId: snapshot.runId, nodePath: '@planner', attempt: 1, invocationId: 'planner-call' }, entries: [], nextSequence: 0, complete: true, hasMore: false, totalEntries: 0 };
  const dom = new JSDOM(html, { url: 'http://127.0.0.1:12345/#fixture', runScripts: 'outside-only', pretendToBeVisual: true });
  t.after(() => { dom.window.dispatchEvent(new dom.window.Event('pagehide')); dom.window.close(); });
  dom.window.TextDecoder = TextDecoder; dom.window.scrollTo = () => {};
  dom.window.fetch = async route => {
    const url = new URL(route, dom.window.location.origin);
    if (url.pathname === '/api/run') return new Response(JSON.stringify(snapshot));
    if (url.pathname === '/api/node-output') return new Response(JSON.stringify({ nodePath: '@planner', attempts: [{ attempt: 1, ref: 'plan-ref', agent: 'codex', openedAt: 1000 }], output }));
    if (url.pathname === '/api/stream') return new Response(JSON.stringify({ type: 'output', nodePath: '@planner', ref: 'plan-ref', output, conversation: [{ id: 'planner-text', kind: 'text', text: 'Actual public planning output', sequence: 1, updatedSequence: 1 }] }) + '\n');
    throw new Error(`Unexpected route ${route}`);
  };
  dom.window.eval(script);
  const d = dom.window.document;
  await waitFor(() => d.querySelector('[data-item="planner-text"]'));
  assert.equal(d.getElementById('node-title').textContent, '规划 Agent');
  assert.equal(d.getElementById('run-status').textContent, '正在规划');
  assert.match(d.getElementById('run-progress').textContent, /尚未生成并验证/);
  assert.match(d.getElementById('planning-notice').textContent, /撰写 Workflow/);
  assert.equal(d.querySelector('.graph-node').dataset.stage, 'planning');
  snapshot = { ...snapshot, runStatus: 'planning-failed', nodes: [{ ...planner, state: 'failed' }] };
  await waitFor(() => d.getElementById('run-status').textContent === '规划失败');
  assert.match(d.getElementById('planning-notice').textContent, /尚无可执行任务图/);
  snapshot = { ...snapshot, rootWorkflow: 'generated-workflow', planId: 'validated-plan', runStatus: 'running', nodes: [{ ...planner, state: 'completed' }, { path: 'worker', title: 'Worker', type: 'code', dependencies: [], state: 'running', attempt: 1 }] };
  await waitFor(() => d.querySelector('.agent-pick[data-node="worker"]'));
  assert.equal(d.getElementById('node-title').textContent, '规划 Agent', 'do not switch away from the selected planner');
  assert.equal(d.getElementById('run-progress').textContent, '已完成 0 / 1 个任务');
  assert.match(d.getElementById('planning-notice').textContent, /已验证的 Workflow/);
  assert.equal(d.querySelectorAll('#graph-edges path').length, 0, 'planner must not invent an execution dependency');
});

test('console reads real selections and streamed output without duplicates, unsafe markup or focus loss', async t => {
  const requests = [], streams = [];
  let offline = false;
  const snapshot = { kind: 'goal', runId: 'run-one', title: 'A real goal', planId: 'plan-one', rootWorkflow: 'workflow-one', runStatus: 'running',
    nodes: [{ path: 'worker', title: 'Worker', type: 'code', agent: 'fixture-agent', model: 'fixture-model', task: '<script>unsafe()</script>', dependencies: [], state: 'running', attempt: 2, startedAt: 1000 },
      { path: 'verify', title: 'Verify', type: 'code', dependencies: ['worker'], state: 'pending', attempt: 0 }],
    events: [{ sequence: 1, type: 'node_started', nodePath: 'worker', at: 1000 }], messages: [{ sequence: 1, from: 'worker', to: 'verify', body: '<img src=x onerror=unsafe()>', at: 1200 }] };
  const attempts = [{ attempt: 1, ref: 'first', agent: 'fixture-agent', model: 'older-model', openedAt: 1000 }, { attempt: 2, ref: 'second', agent: 'fixture-agent', model: 'fixture-model', openedAt: 2000 }];
  const page = (attempt, entries, complete = false) => ({ identity: { runId: 'run-one', nodePath: 'worker', attempt, invocationId: `call-${attempt}` }, entries, nextSequence: entries.at(-1)?.sequence || 0, complete, hasMore: false, totalEntries: entries.length });
  const firstEntry = { sequence: 1, time: 2000, event: { type: 'transport.stdout', text: 'exact stdout <script>unsafe()</script>\n' } };
  const packet = (entries, conversation, complete = false) => JSON.stringify({ type: 'output', nodePath: 'worker', ref: 'second', output: page(2, entries, complete), conversation }) + '\n';
  const dom = new JSDOM(html, { url: 'http://127.0.0.1:12345/#secret-fixture', runScripts: 'outside-only', pretendToBeVisual: true });
  t.after(() => { dom.window.dispatchEvent(new dom.window.Event('pagehide')); dom.window.close(); });
  dom.window.TextDecoder = TextDecoder;
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};
  const scrollCalls = [];
  Object.defineProperty(dom.window.document.documentElement, 'scrollHeight', { configurable: true, value: 4000 });
  dom.window.scrollTo = options => { scrollCalls.push(options); dom.window.scrollY = options.top; };
  dom.window.fetch = async (route, options) => {
    requests.push({ route, authorization: options.headers.Authorization });
    const url = new URL(route, dom.window.location.origin);
    if (url.pathname === '/api/run') { if (offline) throw new Error('offline'); return new Response(JSON.stringify(snapshot)); }
    if (url.pathname === '/api/node-output') {
      if (url.searchParams.get('node') === 'verify') return new Response(JSON.stringify({ nodePath: 'verify', attempts: [], unavailable: 'not-started' }));
      const ref = url.searchParams.get('ref');
      return new Response(JSON.stringify({ nodePath: 'worker', attempts, output: ref === 'first' ? page(1, [{ sequence: 1, time: 1100, event: { type: 'task.failed', error: 'Exit code: 1' } }], true) : page(2, [firstEntry]) }));
    }
    if (url.pathname === '/api/node-artifact') return new Response(JSON.stringify({ path: 'source.txt', action: 'modified', encoding: 'utf8', content: 'actual retained source', size: 22 }));
    if (url.pathname === '/api/stream') {
      if (url.searchParams.get('ref') === 'first') return new Response(JSON.stringify({ type: 'output', nodePath: 'worker', ref: 'first', output: page(1, [], true), conversation: [{ id: 'failed-output', kind: 'status', text: 'Exit code: 1', sequence: 1, updatedSequence: 1, traceSequences: [1] }] }) + '\n');
      let control;
      const body = new ReadableStream({ start(controller) { control = controller; } });
      options.signal.addEventListener('abort', () => { try { control.close(); } catch { /* Already closed. */ } });
      const write = value => control.enqueue(new TextEncoder().encode(value));
      streams.push({ write, close: () => control.close(), route });
      return new Response(body);
    }
    throw new Error(`Unexpected fixture route: ${route}`);
  };
  dom.window.eval(script);
  const d = dom.window.document;
  await waitFor(() => streams.length === 1);
  assert.equal(d.querySelector('[data-view="workspace"]').getAttribute('aria-selected'), 'true');
  assert.equal(d.getElementById('node-title').textContent, 'Worker');
  assert.equal(d.getElementById('task-text').textContent, snapshot.nodes[0].task);
  assert.equal(d.querySelector('#task-text script'), null);
  const tool = { id: 'tool-one', kind: 'tool', name: 'exec', input: 'run-check', text: 'running', status: 'running', sequence: 1, updatedSequence: 1, traceSequences: [1] };
  streams[0].write(packet([firstEntry], [tool]));
  await waitFor(() => d.querySelector('[data-item-trace="tool-one"]'));
  assert.equal(scrollCalls.length, 0, 'reading earlier content does not force a scroll');
  assert.equal(d.getElementById('jump-latest').hidden, false);
  d.querySelector('[data-item-trace="tool-one"]').click();
  const readableTool = d.querySelector('.tool-trace[data-tool="tool-one"]'); const focus = readableTool.querySelector('summary');
  assert.equal(readableTool.open, true); assert.equal(d.activeElement, focus);
  assert.equal(d.getElementById('raw-trace').open, false);
  const raw = d.querySelector('.trace-entry[data-sequence="1"]');
  assert.equal(raw.open, false, 'tool navigation leaves its underlying raw event folded');
  d.getElementById('jump-latest').click(); assert.equal(scrollCalls.length, 1); assert.equal(d.getElementById('jump-latest').hidden, true);
  const artifact = { sequence: 2, time: 2100, event: { type: 'artifact.changes', files: [{ path: 'source.txt', action: 'modified' }] } };
  const textItem = { id: 'answer', kind: 'text', text: 'first chunk', sequence: 2, updatedSequence: 2, traceSequences: [2] };
  const partial = packet([firstEntry, artifact], [{ ...tool, status: 'completed', updatedSequence: 2 }, textItem]);
  streams[0].write(partial.slice(0, 33)); streams[0].write(partial.slice(33));
  await waitFor(() => d.querySelector('[data-item="answer"]'));
  assert.equal(d.querySelectorAll('.trace-entry[data-sequence="1"]').length, 1);
  assert.equal(d.querySelector('.trace-entry[data-sequence="1"]'), raw, 'streaming preserves the original raw event DOM too');
  assert.equal(d.querySelector('.tool-trace[data-tool="tool-one"]'), readableTool);
  assert.equal(readableTool.open, true); assert.equal(d.activeElement, focus);
  await waitFor(() => scrollCalls.length > 1);
  assert.match(d.querySelector('.tool-state').textContent, /已完成/);
  assert.equal(d.querySelector('.raw-text').textContent, firstEntry.event.text);
  const artifactDetail = d.querySelector('[data-artifact="source.txt"]'); artifactDetail.open = true;
  await waitFor(() => artifactDetail.querySelector('.artifact-content').textContent === 'actual retained source');
  streams[0].close();
  await waitFor(() => streams.length === 2);
  assert.match(streams[1].route, /after=2/);
  streams[1].write(packet([artifact], [{ ...tool, status: 'completed', updatedSequence: 2 }, { ...textItem, text: 'first chunk and second chunk', updatedSequence: 3 }], true)); streams[1].close();
  await waitFor(() => d.getElementById('output-status').textContent.includes('已结束'));
  assert.equal(d.querySelectorAll('[data-item="answer"]').length, 1);
  assert.equal(d.querySelector('[data-item="answer"] .item-text').textContent, 'first chunk and second chunk');
  assert.equal(readableTool.open, true); assert.equal(d.activeElement, focus);
  const select = d.getElementById('attempt-select'); select.focus(); select.value = 'first'; select.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  await waitFor(() => d.querySelector('[data-item="failed-output"]'));
  assert.equal(select.value, 'first'); assert.equal(d.activeElement, select);
  assert.match(d.querySelector('.raw-event').textContent, /Exit code: 1/);
  d.querySelector('[data-output-view="conversation"]').click(); d.querySelector('[data-output-view="trace"]').click(); assert.equal(select.value, 'first');
  d.querySelector('[data-view="messages"]').click(); assert.equal(d.querySelector('.message p').textContent, snapshot.messages[0].body); assert.equal(d.querySelector('.message img'), null);
  d.querySelector('.message-head [data-node="verify"]').click(); await waitFor(() => d.getElementById('conversation-empty').textContent.includes('尚未启动'));
  assert.equal(d.getElementById('node-title').textContent, 'Verify'); assert.equal(d.querySelector('[data-view="workspace"]').getAttribute('aria-selected'), 'true');
  offline = true; await waitFor(() => d.getElementById('connection').dataset.state === 'offline'); assert.equal(d.getElementById('run-title').textContent, 'A real goal');
  assert.ok(requests.every(request => request.authorization === 'Bearer secret-fixture'));
  assert.equal(dom.window.localStorage.length, 0); assert.equal(d.body.textContent.includes('secret-fixture'), false);
});

test('console without an access fragment shows an honest denied state without fetching', () => {
  const dom = new JSDOM(html, { url: 'http://127.0.0.1:12345/', runScripts: 'outside-only' });
  dom.window.fetch = () => { throw new Error('Must not fetch without token'); };
  dom.window.eval(script);
  assert.equal(dom.window.document.getElementById('connection').dataset.state, 'denied');
  assert.match(dom.window.document.getElementById('connection').textContent, /缺少访问凭据/);
  dom.window.close();
});

test('a generic workflow node exposes its real lifecycle and result without claiming a saved agent conversation', async t => {
  const dom = new JSDOM(html, { url: 'http://127.0.0.1:12345/#fixture', runScripts: 'outside-only', pretendToBeVisual: true });
  t.after(() => { dom.window.dispatchEvent(new dom.window.Event('pagehide')); dom.window.close(); });
  dom.window.fetch = async route => new Response(JSON.stringify(route === '/api/run' ? {
    kind: 'workflow', runId: 'generic', title: 'Generic workflow', rootWorkflow: 'main', runStatus: 'succeeded',
    nodes: [{ path: 'shell', title: 'Local shell', type: 'code', dependencies: [], state: 'completed', attempt: 1, output: { stdout: 'actual result', exitCode: 0 } }],
    events: [{ sequence: 1, type: 'node_started', nodePath: 'shell', at: 1000 }, { sequence: 2, type: 'node_completed', nodePath: 'shell', at: 1100, data: { output: 'actual result' } }], messages: [],
  } : { nodePath: 'shell', attempts: [], unavailable: 'not-recorded' }));
  dom.window.eval(script);
  await waitFor(() => dom.window.document.querySelector('[data-node-result]'));
  const d = dom.window.document;
  assert.equal(d.querySelectorAll('.node-lifecycle [data-lifecycle]').length, 2);
  assert.match(d.querySelector('[data-node-result] pre').textContent, /actual result/);
  assert.match(d.getElementById('conversation-empty').textContent, /没有保存 Agent 输出/);
  assert.match(d.getElementById('panel-timeline').textContent, /不等于 Agent 进程启动/);
});

test('a stopped incomplete capture retains raw output and does not reconnect until the user reselects it', async t => {
  const dom = new JSDOM(html, { url: 'http://127.0.0.1:12345/#fixture', runScripts: 'outside-only', pretendToBeVisual: true });
  t.after(() => { dom.window.dispatchEvent(new dom.window.Event('pagehide')); dom.window.close(); });
  dom.window.TextDecoder = TextDecoder; dom.window.scrollTo = () => {};
  let streamCalls = 0;
  const output = { identity: { runId: 'incomplete', nodePath: 'broken', attempt: 1, invocationId: 'broken-call' }, entries: [{ sequence: 1, time: 1000, event: { type: 'transport.stderr', text: 'retained before capture stopped' } }], nextSequence: 1, complete: false, hasMore: false, totalEntries: 1 };
  dom.window.fetch = async route => {
    const url = new URL(route, dom.window.location.origin);
    if (url.pathname === '/api/run') return new Response(JSON.stringify({ kind: 'goal', runId: 'incomplete', title: 'Incomplete capture', rootWorkflow: 'main', runStatus: 'failed', nodes: [{ path: 'broken', title: 'Broken', type: 'code', dependencies: [], state: 'failed', attempt: 1 }], events: [], messages: [] }));
    if (url.pathname === '/api/node-output') return new Response(JSON.stringify({ nodePath: 'broken', attempts: [{ attempt: 1, ref: 'broken-ref', agent: 'fixture', openedAt: 1000 }], output }));
    if (url.pathname === '/api/stream') {
      streamCalls++;
      return new Response(JSON.stringify({ type: 'output', nodePath: 'broken', ref: 'broken-ref', output, conversation: [] }) + '\n' + JSON.stringify({ type: 'stream-ended', nodePath: 'broken', ref: 'broken-ref', complete: false, reason: 'capture-incomplete' }) + '\n');
    }
    throw new Error('Unexpected route');
  };
  dom.window.eval(script);
  const d = dom.window.document;
  await waitFor(() => d.getElementById('output-status').textContent.includes('记录不完整'));
  assert.match(d.querySelector('.raw-text').textContent, /retained before capture stopped/);
  await new Promise(resolve => setTimeout(resolve, 1700));
  assert.equal(streamCalls, 1, 'an incomplete terminal capture must not reconnect forever');
  d.querySelector('.agent-pick[data-node="broken"]').click();
  await waitFor(() => streamCalls === 2);
  assert.equal(d.querySelectorAll('.trace-entry[data-sequence="1"]').length, 1);
});
