import assert from 'node:assert/strict';
import test from 'node:test';
import { createConversationProjector } from '../src/observability/conversationProjection';
import type { NodeOutputEntry } from '../src/observability/nodeOutput';

function entry(sequence: number, text: string, type = 'transport.stdout'): NodeOutputEntry {
  return { sequence, time: sequence, event: { type, text } };
}
function json(sequence: number, value: unknown) { return entry(sequence, JSON.stringify(value) + '\n'); }

test('Codex partial JSONL replaces item snapshots and preserves distinct IDs with equal text', () => {
  const p = createConversationProjector({ agent: 'codex', invocationId: 'i' });
  const raw = JSON.stringify({ type: 'item.updated', item: { id: 'one', type: 'agent_message', text: '雪' } });
  assert.equal(p.push([entry(1, raw.slice(0, 25))]).length, 0);
  const first = p.push([entry(2, raw.slice(25) + '\n')]);
  assert.equal(first[0]?.text, '雪'); assert.deepEqual(first[0]?.traceSequences, [1, 2]);
  const all = p.push([json(3, { type: 'item.completed', item: { id: 'one', type: 'agent_message', text: '雪' } }),
    json(4, { type: 'item.completed', item: { id: 'two', type: 'agent_message', text: '雪' } })]);
  assert.equal(all.length, 2); assert.equal(all[0]?.id, first[0]?.id);
  all[0]!.text = 'mutated'; assert.equal(p.items()[0]?.text, '雪');
  assert.equal(p.push([json(4, {})]).length, 2);
});

test('Codex tools share IDs and finish with output or failure', () => {
  const p = createConversationProjector({ agent: 'codex', invocationId: 'i' });
  const items = p.push([json(1, { type: 'item.started', item: { id: 'cmd', type: 'command_execution', command: 'test' } }),
    json(2, { type: 'item.completed', item: { id: 'cmd', type: 'command_execution', command: 'test', aggregated_output: 'failed\n', exit_code: 1 } })]);
  assert.equal(items.length, 1); assert.equal(items[0]?.status, 'failed'); assert.equal(items[0]?.output, 'failed\n');
  assert.deepEqual(items[0]?.traceSequences, [1, 2]);
});

test('Claude public text and thinking deltas reconcile final blocks and tool results', () => {
  const p = createConversationProjector({ agent: 'claude-code', invocationId: 'i' });
  const items = p.push([
    json(1, { type: 'stream_event', event: { type: 'message_start', message: { id: 'm' } } }),
    json(2, { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hello' } } }),
    json(3, { type: 'stream_event', event: { type: 'content_block_delta', index: 1, delta: { type: 'thinking_delta', thinking: 'public thought' } } }),
    json(4, { type: 'assistant', message: { id: 'm', content: [{ type: 'text', text: 'hello world' }, { type: 'thinking', thinking: 'public thought' }, { type: 'tool_use', id: 'call', name: 'Read', input: { file: 'a' } }] } }),
    json(5, { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'call', content: 'bytes', is_error: false }] } }),
  ]);
  assert.equal(items.length, 3); assert.equal(items[0]?.text, 'hello world');
  assert.equal(items[1]?.kind, 'thinking'); assert.equal(items[2]?.output, 'bytes'); assert.equal(items[2]?.status, 'completed');
  assert.equal(items[2]?.name, 'Read'); assert.deepEqual(items[2]?.input, { file: 'a' });
});

test('Pi final message replaces streamed content and tool end updates the matching call', () => {
  const p = createConversationProjector({ agent: 'pi', invocationId: 'i' });
  const items = p.push([
    json(1, { type: 'message_start', message: { role: 'assistant' } }),
    json(2, { type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'hello' } }),
    json(3, { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'hello world' }] } }),
    json(4, { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'hello world' }] } }),
    json(5, { type: 'tool_execution_start', toolCallId: 'call', toolName: 'bash', args: { command: 'test' } }),
    json(6, { type: 'tool_execution_end', toolCallId: 'call', toolName: 'bash', result: { content: 'error' }, isError: true }),
  ]);
  assert.equal(items.length, 2); assert.equal(items[0]?.text, 'hello world'); assert.equal(items[1]?.status, 'failed');
});

test('OpenCode tool state upserts; unknown raw and stderr never become conversation text', () => {
  const p = createConversationProjector({ agent: 'opencode', invocationId: 'i' });
  const items = p.push([json(1, { type: 'tool_use', part: { id: 'p', callID: 'c', tool: 'read', state: { status: 'running', input: { path: 'a' } } } }),
    json(2, { type: 'tool_use', part: { id: 'p', callID: 'c', tool: 'read', state: { status: 'completed', output: 'bytes' } } }),
    json(3, { type: 'new_unknown', text: 'not assistant' }), entry(4, 'raw diagnostic\n'), entry(5, 'stderr', 'transport.stderr')]);
  assert.equal(items.length, 1); assert.equal(items[0]?.output, 'bytes'); assert.equal(items[0]?.status, 'completed');
  assert.deepEqual(items[0]?.input, { path: 'a' });
});

test('finish handles non-newline JSON tail and plain providers preserve whitespace', () => {
  const p = createConversationProjector({ agent: 'codex', invocationId: 'i' });
  p.push([entry(1, JSON.stringify({ type: 'item.completed', item: { id: 'x', type: 'reasoning', text: 'public' } }))]);
  assert.equal(p.items().length, 0); assert.equal(p.finish()[0]?.kind, 'thinking'); assert.equal(p.finish().length, 1);
  const plain = createConversationProjector({ agent: 'custom', invocationId: 'j' });
  assert.equal(plain.push([entry(1, '  a\n'), entry(2, 'b\r\n'), entry(3, 'diagnostic', 'transport.stderr')])[0]?.text, '  a\nb\r\n');
});

test('Claude partial tool arguments remain visible and final snapshots do not reopen completed calls', () => {
  const p = createConversationProjector({ agent: 'claude-code', invocationId: 'i' });
  p.push([json(1, { type: 'stream_event', event: { type: 'message_start', message: { id: 'm' } } }),
    json(2, { type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'call', name: 'Read', input: {} } } }),
    json(3, { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"path":' } } })]);
  assert.equal(p.items()[0]?.input, '{"path":');
  p.push([json(4, { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '"a"}' } } }),
    json(5, { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'call', content: 'bytes' }] } }),
    json(6, { type: 'assistant', message: { id: 'm', content: [{ type: 'tool_use', id: 'call', name: 'Read', input: { path: 'a' } }] } })]);
  assert.deepEqual(p.items()[0]?.input, { path: 'a' }); assert.equal(p.items()[0]?.status, 'completed');
});

test('journal task lifecycle exposes failure and cancellation without inventing assistant content', () => {
  const p = createConversationProjector({ agent: 'codex', invocationId: 'i' });
  p.push([{ sequence: 1, time: 1, event: { type: 'agent.result', result: { ok: false, summary: 'CLI failed' } } }]);
  assert.equal(p.items()[0]?.kind, 'status'); assert.equal(p.items()[0]?.status, 'failed');
  p.push([{ sequence: 2, time: 2, event: { type: 'task.cancelled', error: 'Cancelled' } }]);
  assert.equal(p.items()[0]?.status, 'cancelled');
});

test('Claude result body supplies fallback only when no exposed assistant text exists', () => {
  const p = createConversationProjector({ agent: 'claude-code', invocationId: 'i' });
  assert.equal(p.push([json(1, { type: 'result', result: 'final result' })])[0]?.text, 'final result');
  const q = createConversationProjector({ agent: 'claude-code', invocationId: 'j' });
  const items = q.push([json(1, { type: 'assistant', message: { id: 'm', content: [{ type: 'text', text: 'body' }] } }), json(2, { type: 'result', result: 'body' })]);
  assert.equal(items.length, 1);
  q.push([json(3, { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'future_delta', text: 'unknown text', thinking: 'unknown thinking' } } })]);
  assert.equal(q.items().length, 1); assert.equal(q.items()[0]?.text, 'body');
});

test('Pi canonical delta-only wire reconciles block ends and streamed toolcall arguments', () => {
  const p = createConversationProjector({ agent: 'pi', invocationId: 'i' });
  p.push([json(1, { type: 'message_start', message: { role: 'assistant' } }),
    json(2, { type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'partial' } }),
    json(3, { type: 'message_update', assistantMessageEvent: { type: 'thinking_end', contentIndex: 0, content: 'authoritative thought' } }),
    json(4, { type: 'message_update', assistantMessageEvent: { type: 'toolcall_start', contentIndex: 1, id: 'call', toolName: 'read' } }),
    json(5, { type: 'message_update', assistantMessageEvent: { type: 'toolcall_delta', contentIndex: 1, delta: '{"path":' } }),
    json(6, { type: 'message_update', assistantMessageEvent: { type: 'toolcall_delta', contentIndex: 1, delta: '"a"}' } }),
    json(7, { type: 'message_update', assistantMessageEvent: { type: 'toolcall_end', contentIndex: 1, toolCall: { type: 'toolCall', id: 'call', name: 'read', arguments: { path: 'a' } } } }),
    json(8, { type: 'tool_execution_end', toolCallId: 'call', toolName: 'read', result: { content: [{ type: 'text', text: 'bytes' }] }, isError: false })]);
  assert.equal(p.items().length, 2); assert.equal(p.items()[0]?.text, 'authoritative thought');
  assert.deepEqual(p.items()[1]?.input, { path: 'a' }); assert.equal(p.items()[1]?.status, 'completed');
  assert.deepEqual(p.items()[1]?.traceSequences, [4, 5, 6, 7, 8]);
});

test('CLI completion status is overridden by later verification failure', () => {
  const p = createConversationProjector({ agent: 'codex', invocationId: 'i' });
  p.push([{ sequence: 1, time: 1, event: { type: 'agent.result', result: { ok: true, summary: 'CLI ended' } } }]);
  assert.equal(p.items()[0]?.status, 'completed');
  p.push([{ sequence: 2, time: 2, event: { type: 'task.failed', error: 'Acceptance failed' } }]);
  assert.equal(p.items()[0]?.status, 'failed'); assert.equal(p.items()[0]?.text, 'Acceptance failed');
});

test('Codex exec snapshots replace command output, expose MCP results and ignore unknown delta fields', () => {
  const p = createConversationProjector({ agent: 'codex', invocationId: 'i' });
  const items = p.push([
    json(1, { type: 'item.started', item: { id: 'c', type: 'command_execution', command: 'test', aggregated_output: '', status: 'in_progress' } }),
    json(2, { type: 'item.updated', item: { id: 'c', type: 'command_execution', command: 'test', aggregated_output: 'partial', status: 'in_progress' } }),
    json(3, { type: 'item.completed', item: { id: 'c', type: 'command_execution', command: 'test', aggregated_output: 'partial\nfinal', exit_code: 0, status: 'completed' } }),
    json(4, { type: 'item.completed', item: { id: 'm', type: 'mcp_tool_call', tool: 'read', arguments: {}, result: { content: [{ type: 'text', text: 'bytes' }] }, status: 'completed' } }),
    json(5, { type: 'item.delta', item: { id: 'unknown', type: 'agent_message', text: 'not canonical' } }),
  ]);
  assert.equal(items.length, 2); assert.equal(items[0]?.output, 'partial\nfinal');
  assert.match(items[1]?.output ?? '', /bytes/); assert.equal(items[0]?.sequence, 1);
});

test('Copilot schema data maps message/reasoning deltas, final snapshots and complete tool output', () => {
  const p = createConversationProjector({ agent: 'copilot', invocationId: 'i' });
  const items = p.push([
    json(1, { type: 'assistant.message_delta', data: { messageId: 'm', deltaContent: 'hello' } }),
    json(2, { type: 'assistant.reasoning_delta', data: { reasoningId: 'r', deltaContent: 'public' } }),
    json(3, { type: 'assistant.reasoning', data: { reasoningId: 'r', content: 'public thought' } }),
    json(4, { type: 'assistant.message', data: { messageId: 'm', content: 'hello world', reasoningText: 'public thought', toolRequests: [{ toolCallId: 't', name: 'read', arguments: { path: 'a' } }] } }),
    json(5, { type: 'tool.execution_start', data: { toolCallId: 't', toolName: 'read', arguments: { path: 'a' } } }),
    json(6, { type: 'tool.execution_partial_result', data: { toolCallId: 't', partialOutput: 'part' } }),
    json(7, { type: 'tool.execution_partial_result', data: { toolCallId: 't', partialOutput: 'ial' } }),
    json(8, { type: 'tool.execution_complete', data: { toolCallId: 't', success: true, result: { content: 'short', detailedContent: 'full\noutput' } } }),
    json(9, { type: 'assistant.message', data: { messageId: 'm2', content: 'hello world' } }),
  ]);
  assert.equal(items.length, 4); assert.equal(items[0]?.text, 'hello world');
  assert.equal(items[1]?.text, 'public thought'); assert.equal(items[2]?.output, 'full\noutput');
  assert.equal(items[2]?.status, 'completed'); assert.deepEqual(items[2]?.input, { path: 'a' });
  assert.notEqual(items[0]?.id, items[3]?.id);
});

test('Copilot unknown structured payloads and encrypted thought remain in Trace, plain fallback retains whitespace', () => {
  const p = createConversationProjector({ agent: 'copilot', invocationId: 'i' });
  p.push([json(1, { type: 'unknown', data: { content: 'never classify' } }),
    json(2, { type: 'assistant.message', data: { messageId: 'm', content: '', reasoningOpaque: 'secret-ciphertext', encryptedContent: 'not public' } }),
    json(3, { type: 'tool.execution_complete', data: { toolCallId: 't', success: false, error: { message: 'command failed' } } }),
    entry(4, 'plain \r\n'), entry(5, 'tail'), entry(6, 'stderr', 'transport.stderr')]);
  const items = p.finish();
  assert.equal(items.some(item => item.kind === 'thinking'), false);
  assert.equal(items.find(item => item.kind === 'tool')?.status, 'failed');
  assert.equal(items.find(item => item.id.endsWith('/plain-stdout'))?.text, 'plain \r\ntail');
});
