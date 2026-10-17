'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const vm = require('node:vm');
function descriptions() {
  const context = { window: {} };
  vm.runInNewContext(fs.readFileSync(path.resolve(__dirname, '../src/console/assets/toolPresentation.js'), 'utf8'), context);
  return context.window.WorkflowToolView;
}

test('tool description unwraps pwsh and PowerShell switches while retaining complete command parameters and output', () => {
  const view = descriptions();
  for (const launcher of ['pwsh.exe', 'powershell.exe', 'PwSh']) {
    const body = "Get-Content -LiteralPath 'input.json' -Raw";
    const command = `"C:\\Program Files\\PowerShell\\7\\${launcher}" -NoProfile -NonInteractive -NoLogo -ExecutionPolicy Bypass -Command "${body}"`;
    const input = { command, cwd: 'C:\\original\\workspace', timeout: 5000 };
    const output = 'not JSON; literal output\n' + 'x'.repeat(2000);
    const item = view.describe({ name: 'exec', input, output });
    assert.equal(item.title, '读取 input.json'); assert.equal(item.commandPreview, body); assert.equal(item.commandText, body);
    assert.equal(item.command, command); assert.equal(item.parameters, input); assert.equal(item.output, output);
  }
});

test('tool description identifies quoted Node and Python scripts without treating script semicolons as shell composition', () => {
  const view = descriptions();
  for (const [body, title] of [
    ["& 'D:\\NodeJs\\node.exe' -e 'const fs=require(\"node:fs\"); const data={result:4}; console.log(data);'", '执行 Node.js 脚本'],
    ["& 'C:\\Python\\python.exe' -c 'import json; print(json.dumps({\"result\":4}));'", '执行 Python 脚本'],
    ["node scripts/check.cjs --message 'one;two && three'", '执行 check.cjs'],
    ["python 'scripts/check.py'", '执行 check.py'],
  ]) {
    const command = `"C:\\PowerShell\\pwsh.exe" -NoLogo -NonInteractive -Command "${body}"`;
    const item = view.describe({ name: command });
    assert.equal(item.title, title); assert.equal(item.command, command); assert.equal(item.commandText, body);
    assert(!item.commandPreview.includes('C:\\PowerShell'));
  }
});

test('tool description preserves non-command launches and still detects unquoted shell composition', () => {
  const view = descriptions();
  for (const command of ['pwsh.exe -File script.ps1', 'pwsh.exe -EncodedCommand opaque', 'pwsh.exe -Unknown -Command "Get-Content input.json"', 'echo powershell.exe -Command "data only"']) {
    const item = view.describe({ name: 'exec', input: { command } });
    assert.equal(item.commandText, command); assert.equal(item.command, command);
  }
  for (const body of ['Get-Content input.json; Remove-Item other.txt', 'rg --files && git status', 'git status || echo failed']) {
    const item = view.describe({ name: 'exec', input: { command: `pwsh.exe -NoProfile -Command "${body}"` } });
    assert.equal(item.title, '执行复合命令'); assert.equal(item.commandText, body);
  }
});
function fixture(t) {
  const dom = new JSDOM('<div id="value"></div>', { runScripts: 'outside-only' });
  t.after(() => dom.window.close());
  dom.window.eval(fs.readFileSync(path.resolve(__dirname, '../src/console/assets/toolPresentation.js'), 'utf8'));
  return { view: dom.window.WorkflowToolView, container: dom.window.document.querySelector('#value') };
}
test('PowerShell command describes the file, previews its action and preserves the exact launcher', t => {
  const { view } = fixture(t);
  const command = '"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -Command "Get-Content -LiteralPath request.json -Raw"';
  const item = view.describe({ name: command, status: 'completed', output: '{"task":"read diagnostics"}' });
  assert.match(item.title, /request\.json/);
  assert.equal(item.commandPreview, 'Get-Content -LiteralPath request.json -Raw');
  assert.equal(item.command, command);
  assert.match(item.summary, /read diagnostics/);
});
test('JSON encoded output and nested fields become readable data with real newlines', t => {
  const { view, container } = fixture(t);
  const output = JSON.stringify(JSON.stringify({ task: 'first\nsecond', metadata: { count: 2 }, sum: [4, 7, -2, 0], sort: [5, 1, 5, -2], slug: 'Hello Workflow Console' }));
  const item = view.describe({ name: 'read_file', input: { file_path: '/tmp/input.json' }, output });
  assert.match(item.title, /input\.json/);
  assert.deepEqual(JSON.parse(JSON.stringify(item.output.sum)), [4, 7, -2, 0]);
  view.renderValue(container, output);
  assert.match(container.textContent, /first\nsecond/);
  assert.match(container.textContent, /Hello Workflow Console/);
  assert.equal(container.textContent.includes('\\"task\\"'), false);
  assert.match(container.textContent, /metadata/);
});
test('literal Windows paths, multiline stdout and falsy output remain faithful', t => {
  const { view, container } = fixture(t);
  const literal = 'C:\\new\\test\\file.json';
  view.renderValue(container, literal);
  assert.equal(container.textContent, literal);
  for (const output of [0, false, null]) {
    const described = view.describe({ name: 'exec', output });
    assert.equal(described.output, output);
    assert.equal(described.summary, String(output));
    view.renderValue(container, output);
    assert.equal(container.textContent, String(output));
  }
  const stdout = 'input.json\r\nrequest.json\r\n';
  assert.match(view.describe({ name: 'exec', output: stdout }).summary, /input\.json.*request\.json/);
  view.renderValue(container, stdout);
  assert.equal(container.textContent, stdout);
});
test('partial JSON stays literal until completed and unchanged data keeps DOM identity and folds', t => {
  const { view, container } = fixture(t);
  const partial = '{"task":"unfinished';
  view.renderValue(container, partial);
  assert.equal(container.textContent, partial);
  const complete = '{"task":{"lines":"one\\ntwo"},"metadata":{"model":"example"}}';
  view.renderValue(container, complete);
  assert.match(container.textContent, /one\ntwo/);
  const details = container.querySelector('details');
  assert(details); details.open = false;
  const node = container.firstChild;
  view.renderValue(container, complete);
  assert.equal(container.firstChild, node);
  assert.equal(container.querySelector('details'), details);
  assert.equal(details.open, false);
  view.renderValue(container, '{"task":{"lines":"changed"},"metadata":{"model":"example"}}');
  assert.equal(container.querySelector('details').open, false);
});
test('long nested metadata is folded but complete and raw HTML never executes', t => {
  const { view, container } = fixture(t);
  const unsafe = '<img src=x onerror="window.executed=true"><script>window.executed=true</script>';
  const payload = { task: unsafe, metadata: { complete: 'x'.repeat(900) + 'END_OF_METADATA' } };
  view.renderValue(container, payload);
  assert.match(container.textContent, /END_OF_METADATA/);
  const details = [...container.querySelectorAll('details')].find(node => node.querySelector('summary').textContent.startsWith('complete'));
  assert(details); assert.equal(details.open, false);
  assert.equal(container.querySelector('img,script'), null);
  assert.match(container.textContent, /<img/);
});

test('changing data restores the focused nested field and preserves external focus', t => {
  const { view, container } = fixture(t);
  const document = container.ownerDocument;
  const initial = { task: { metadata: { count: 1 } }, other: { ready: false } };
  view.renderValue(container, initial);
  const findField = fieldPath => [...container.querySelectorAll('details')].find(node => node.dataset.valuePath === fieldPath);
  findField('$/task').open = true;
  const nested = findField('$/task/metadata'); nested.open = false;
  nested.querySelector('summary').focus();
  assert.equal(document.activeElement, nested.querySelector('summary'));
  view.renderValue(container, { task: { metadata: { count: 2 } }, other: { ready: true } });
  assert.equal(document.activeElement, findField('$/task/metadata').querySelector('summary'));
  assert.equal(findField('$/task/metadata').open, false);
  assert.equal(findField('$/task').open, true);
  const outside = document.createElement('button'); document.body.append(outside); outside.focus();
  view.renderValue(container, { task: { metadata: { count: 3 } } });
  assert.equal(document.activeElement, outside);
});

test('tool description summarizes the actual low-cost sum run commands without truncating launcher paths into the action', () => {
  const view = descriptions();
  const tools = [
  {
    "name": "\"C:\\\\Users\\\\shystone\\\\.cache\\\\codex-runtimes\\\\codex-primary-runtime\\\\dependencies\\\\native\\\\powershell\\\\pwsh.exe\" -NoProfile -Command \"& 'D:\\\\NodeJs\\\\node.exe' 'F:\\\\AIProject\\\\Nomi\\\\packages\\\\idea-pipeline\\\\dist\\\\skills\\\\agent-coordination\\\\scripts\\\\client.cjs' status\"",
    "output": "{\"tasks\":{\"sum\":{\"state\":\"running\",\"attempt\":1},\"slug\":{\"state\":\"running\",\"attempt\":1},\"verify\":{\"state\":\"pending\",\"attempt\":0}}}\n"
  },
  {
    "name": "\"C:\\\\Users\\\\shystone\\\\.cache\\\\codex-runtimes\\\\codex-primary-runtime\\\\dependencies\\\\native\\\\powershell\\\\pwsh.exe\" -NoProfile -Command \"& 'D:\\\\NodeJs\\\\node.exe' 'F:\\\\AIProject\\\\Nomi\\\\packages\\\\idea-pipeline\\\\dist\\\\skills\\\\agent-coordination\\\\scripts\\\\client.cjs' send 'slug' 'sum started' --key 'cheap-sum-v1'\"",
    "output": "{\"message\":{\"sequence\":2,\"from\":\"sum\",\"to\":\"slug\",\"body\":\"sum started\",\"at\":1791924516442,\"idempotencyKey\":\"cheap-sum-v1\"}}\n"
  },
  {
    "name": "\"C:\\\\Users\\\\shystone\\\\.cache\\\\codex-runtimes\\\\codex-primary-runtime\\\\dependencies\\\\native\\\\powershell\\\\pwsh.exe\" -NoProfile -Command \"& 'D:\\\\NodeJs\\\\node.exe' 'F:\\\\AIProject\\\\Nomi\\\\packages\\\\idea-pipeline\\\\dist\\\\skills\\\\agent-coordination\\\\scripts\\\\client.cjs' inbox\"",
    "output": "{\"messages\":[{\"sequence\":1,\"from\":\"slug\",\"to\":\"sum\",\"body\":\"slug started\",\"at\":1791924511995,\"idempotencyKey\":\"cheap-slug-v1\"}],\"nextCursor\":2}\n"
  },
  {
    "name": "\"C:\\\\Users\\\\shystone\\\\.cache\\\\codex-runtimes\\\\codex-primary-runtime\\\\dependencies\\\\native\\\\powershell\\\\pwsh.exe\" -NoProfile -Command \"& 'D:\\\\NodeJs\\\\node.exe' -e 'const fs=require(\\\"node:fs\\\"); const assert=require(\\\"node:assert/strict\\\"); const expected={kind:\\\"sum\\\",input:[2,3,-1],result:4}; const encoded=JSON.stringify(expected); fs.writeFileSync(\\\"sum.json\\\",encoded,{encoding:\\\"utf8\\\"}); const raw=fs.readFileSync(\\\"sum.json\\\",\\\"utf8\\\"); const actual=JSON.parse(raw); assert.deepStrictEqual(actual,expected); if(raw\"'!==encoded) throw new Error(\"sum.json bytes differ from the required compact JSON\"); console.log(JSON.stringify({file:\"sum.json\",raw,deepEqual:true,exactEncoding:true}));'\"'\"",
    "output": "{\"file\":\"sum.json\",\"raw\":\"{\\\"kind\\\":\\\"sum\\\",\\\"input\\\":[2,3,-1],\\\"result\\\":4}\",\"deepEqual\":true,\"exactEncoding\":true}\n"
  },
  {
    "name": "\"C:\\\\Users\\\\shystone\\\\.cache\\\\codex-runtimes\\\\codex-primary-runtime\\\\dependencies\\\\native\\\\powershell\\\\pwsh.exe\" -NoProfile -Command \"& 'D:\\\\NodeJs\\\\node.exe' -e 'const fs=require(\\\"node:fs\\\"); const assert=require(\\\"node:assert/strict\\\"); const report={summary:\\\"Sum artifact written and validated\\\",verified:true,evidence:[\\\"Coordinator status exited 0: sum running attempt 1, slug running attempt 1, verify pending.\\\",\\\"Coordinator send to slug with body sum started and key cheap-sum-v1 exited 0; message sequence 2.\\\",\\\"Coordinator inbox exited 0; one message received from slug with body slug started and key cheap-slug-v1.\\\",\\\"sum.json was read back as {\\\\\\\"kind\\\\\\\":\\\\\\\"sum\\\\\\\",\\\\\\\"input\\\\\\\":[2,3,-1],\\\\\\\"result\\\\\\\":4}; JSON.parse plus assert.deepStrictEqual passed, and the raw compact encoding matched exactly.\\\"]}; const encoded=JSON.stringify(report); fs.writeFileSync(\\\".nomi-task-result.json\\\",encoded,{encoding:\\\"utf8\\\"}); const saved=JSON.parse(fs.readFileSync(\\\".nomi-task-result.json\\\",\\\"utf8\\\")); assert.deepStrictEqual(saved,report); console.log(JSON.stringify({file:\\\".nomi-task-result.json\\\",verified:saved.verified,evidenceCount:saved.evidence.length}));'\"",
    "output": "{\"file\":\".nomi-task-result.json\",\"verified\":true,\"evidenceCount\":4}\n"
  }
];
  const titles = ['查看协作任务状态', '发送消息给 slug', '读取协作消息', '执行 Node.js 脚本', '执行 Node.js 脚本'];
  tools.forEach((tool,index) => {
    const item = view.describe(tool);
    assert.equal(item.title,titles[index]);
    assert.equal(item.command,tool.name);
    assert(!item.commandPreview.includes('codex-primary-runtime'));
    assert.match(item.commandPreview,/node.exe/);
    assert(item.commandPreview.length <= 241);
    assert.deepEqual(JSON.parse(JSON.stringify(item.output)),JSON.parse(tool.output));
    assert(item.commandText.includes(index < 3 ? 'client.cjs' : 'const fs=require'));
  });
  assert.match(view.describe(tools[1]).commandPreview,/client.cjs send 'slug' 'sum started'/);
});
