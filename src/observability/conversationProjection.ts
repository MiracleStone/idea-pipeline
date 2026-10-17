import type { NodeOutputEntry } from './nodeOutput';

export interface ConversationItem {
  id: string;
  kind: 'text' | 'thinking' | 'tool' | 'status';
  text?: string;
  name?: string;
  input?: unknown;
  output?: string;
  status?: 'running' | 'completed' | 'failed' | 'cancelled';
  exitCode?: number | null;
  sequence: number;
  updatedSequence: number;
  traceSequences: number[];
}
type Obj = Record<string, any>;
function obj(value: unknown): Obj { return value && typeof value === 'object' && !Array.isArray(value) ? value as Obj : {}; }
function state(value: unknown): ConversationItem['status'] {
  if (['failed', 'error'].includes(String(value))) return 'failed';
  if (['cancelled', 'aborted'].includes(String(value))) return 'cancelled';
  if (['completed', 'success', 'done'].includes(String(value))) return 'completed';
  return 'running';
}

/** Incremental view of public provider events. The original journal remains the complete trace. */
export function createConversationProjector(options: { agent: string; invocationId: string }) {
  const records = new Map<string, ConversationItem>();
  const claudeTools = new Map<string, { id: string; json: string }>();
  const piTools = new Map<string, { id: string; json: string }>();
  const seen = new Set<number>();
  const structured = ['codex', 'claude-code', 'pi', 'opencode', 'copilot'].includes(options.agent);
  let pending = '', pendingSequences: number[] = [], ordinal = 0, piMessage = 0, lastSequence = 0;
  const links = (sequences: number[]) => [...new Set(sequences)];
  const upsert = (key: string, value: Partial<ConversationItem> & Pick<ConversationItem, 'kind'>, sequences: number[], delta = false) => {
    const id = `${options.invocationId}/${key}`, previous = records.get(id);
    const defined = Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined));
    const item: ConversationItem = { id, sequence: previous?.sequence ?? Math.min(...sequences), updatedSequence: Math.max(...sequences),
      traceSequences: links([...(previous?.traceSequences ?? []), ...sequences]), ...previous, ...defined, kind: value.kind };
    item.updatedSequence = Math.max(previous?.updatedSequence ?? 0, ...sequences);
    item.traceSequences = links([...(previous?.traceSequences ?? []), ...sequences]);
    if (delta && value.text !== undefined) item.text = (previous?.text ?? '') + value.text;
    if (item.kind === 'tool' && previous?.status && previous.status !== 'running' && value.status === 'running') item.status = previous.status;
    records.set(id, item);
  };
  const block = (key: string, value: Obj, sequences: number[]) => {
    if (value.type === 'text' && typeof value.text === 'string') upsert(key, { kind: 'text', text: value.text }, sequences);
    if (['thinking', 'reasoning'].includes(value.type) && typeof (value.thinking ?? value.text) === 'string') upsert(key, { kind: 'thinking', text: value.thinking ?? value.text }, sequences);
    if (['tool_use', 'toolCall'].includes(value.type)) upsert(`tool/${value.id ?? key}`, { kind: 'tool', name: value.name, input: value.input ?? value.arguments, status: 'running' }, sequences);
    if (value.type === 'tool_result') upsert(`tool/${value.tool_use_id ?? key}`, { kind: 'tool', output: typeof value.content === 'string' ? value.content : JSON.stringify(value.content ?? ''), status: value.is_error ? 'failed' : 'completed' }, sequences);
  };
  const parse = (raw: string, sequences: number[], ending = '\n') => {
    let event: Obj;
    try { event = obj(JSON.parse(raw)); } catch {
      if (options.agent === 'copilot' && (raw || ending)) upsert('plain-stdout', { kind: 'text', text: raw + ending }, sequences, true);
      return;
    }
    if (options.agent === 'codex') {
      if (!['item.started', 'item.updated', 'item.completed'].includes(event.type)) return;
      const item = obj(event.item), key = String(item.id ?? `anonymous-${++ordinal}`);
      if (['agent_message', 'reasoning'].includes(item.type) && typeof item.text === 'string') upsert(key, { kind: item.type === 'reasoning' ? 'thinking' : 'text', text: item.text }, sequences);
      else if (['command_execution', 'mcp_tool_call', 'web_search', 'file_change'].includes(item.type)) upsert(`tool/${key}`, {
        kind: 'tool', name: item.command ?? item.tool ?? item.type, input: item.arguments ?? item.changes ?? item.query,
        ...(typeof item.exit_code === 'number' || item.exit_code === null ? { exitCode: item.exit_code } : {}),
        ...(typeof item.aggregated_output === 'string' ? { output: item.aggregated_output }
          : item.type === 'mcp_tool_call' && item.result !== undefined ? { output: JSON.stringify(item.result) }
            : item.type === 'mcp_tool_call' && typeof obj(item.error).message === 'string' ? { output: item.error.message } : {}),
        status: item.exit_code && item.exit_code !== 0 ? 'failed' : event.type === 'item.completed' ? state(item.status ?? 'completed') : state(item.status),
      }, sequences);
    } else if (options.agent === 'claude-code') {
      if (['assistant', 'user'].includes(event.type)) {
        const message = obj(event.message), messageId = String(message.id ?? `message-${ordinal}`);
        if (Array.isArray(message.content)) message.content.forEach((value: unknown, index: number) => block(`${messageId}/${index}`, obj(value), sequences));
        ordinal++;
      } else if (event.type === 'result' && typeof event.result === 'string'
        && ![...records.values()].some(item => item.kind === 'text' && item.text)) {
        upsert('result-text', { kind: 'text', text: event.result }, sequences);
      } else if (event.type === 'stream_event') {
        const stream = obj(event.event), index = stream.index ?? 0;
        if (stream.type === 'message_start') { const message = obj(stream.message); activeClaude = String(message.id ?? `message-${ordinal}`); }
        const key = `${activeClaude}/${index}`;
        if (stream.type === 'content_block_start') {
          const content = obj(stream.content_block);
          block(key, content, sequences);
          if (content.type === 'tool_use') claudeTools.set(key, { id: String(content.id ?? key), json: '' });
        }
        if (stream.type === 'content_block_delta') {
          const delta = obj(stream.delta);
          if (delta.type === 'text_delta' && typeof delta.text === 'string') upsert(key, { kind: 'text', text: delta.text }, sequences, true);
          if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') upsert(key, { kind: 'thinking', text: delta.thinking }, sequences, true);
          const tool = claudeTools.get(key);
          if (tool && delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
            tool.json += delta.partial_json;
            let input: unknown = tool.json;
            try { input = JSON.parse(tool.json); } catch { /* Partial input remains visible until it becomes JSON. */ }
            upsert(`tool/${tool.id}`, { kind: 'tool', input }, sequences);
          }
        }
      }
    } else if (options.agent === 'pi') {
      if (event.type === 'message_start' && obj(event.message).role === 'assistant') piMessage++;
      const message = obj(event.message), messageId = String(message.id ?? `message-${piMessage}`);
      if (event.type === 'message_update') {
        const delta = obj(event.assistantMessageEvent), key = `${String(obj(event.message).id ?? `message-${piMessage}`)}/${delta.contentIndex ?? 0}`;
        if (['text_delta', 'thinking_delta'].includes(delta.type) && typeof delta.delta === 'string') upsert(key, { kind: delta.type === 'text_delta' ? 'text' : 'thinking', text: delta.delta }, sequences, true);
        if (['text_end', 'thinking_end'].includes(delta.type) && typeof delta.content === 'string') upsert(key, { kind: delta.type === 'text_end' ? 'text' : 'thinking', text: delta.content }, sequences);
        if (delta.type === 'toolcall_start' && typeof delta.id === 'string' && typeof delta.toolName === 'string') {
          piTools.set(key, { id: delta.id, json: '' });
          upsert(`tool/${delta.id}`, { kind: 'tool', name: delta.toolName, status: 'running' }, sequences);
        }
        const tool = piTools.get(key);
        if (delta.type === 'toolcall_delta' && tool && typeof delta.delta === 'string') {
          tool.json += delta.delta;
          let input: unknown = tool.json;
          try { input = JSON.parse(tool.json); } catch { /* The wire carries serialized argument fragments. */ }
          upsert(`tool/${tool.id}`, { kind: 'tool', input }, sequences);
        }
        if (delta.type === 'toolcall_end' && obj(delta.toolCall).type === 'toolCall') block(key, obj(delta.toolCall), sequences);
      }
      if (event.type === 'message_end' && message.role === 'assistant' && Array.isArray(message.content)) message.content.forEach((value: unknown, index: number) => block(`${messageId}/${index}`, obj(value), sequences));
      if (['tool_execution_start', 'tool_execution_update', 'tool_execution_end'].includes(event.type)) upsert(`tool/${event.toolCallId ?? event.toolName ?? ++ordinal}`, {
        kind: 'tool', name: event.toolName, ...(event.args !== undefined ? { input: event.args } : {}),
        ...(event.result !== undefined || event.partialResult !== undefined ? { output: JSON.stringify(event.result ?? event.partialResult) } : {}),
        status: event.type === 'tool_execution_end' ? event.isError ? 'failed' : 'completed' : 'running',
      }, sequences);
    } else if (options.agent === 'copilot') {
      // Published Copilot session-events schema: event.data holds all public payloads.
      const data = obj(event.data);
      if (['assistant.message', 'assistant.message_delta'].includes(event.type) && typeof data.messageId === 'string') {
        const text = event.type === 'assistant.message_delta' ? data.deltaContent : data.content;
        if (typeof text === 'string') upsert(`message/${data.messageId}`, { kind: 'text', text }, sequences, event.type === 'assistant.message_delta');
        if (event.type === 'assistant.message' && typeof data.reasoningText === 'string'
          && ![...records.values()].some(item => item.kind === 'thinking')) {
          upsert(`message-reasoning/${data.messageId}`, { kind: 'thinking', text: data.reasoningText }, sequences);
        }
        if (event.type === 'assistant.message' && Array.isArray(data.toolRequests)) for (const rawTool of data.toolRequests) {
          const tool = obj(rawTool);
          if (typeof tool.toolCallId === 'string' && typeof tool.name === 'string') upsert(`tool/${tool.toolCallId}`, {
            kind: 'tool', name: tool.name, input: tool.arguments, status: 'running',
          }, sequences);
        }
      }
      if (['assistant.reasoning', 'assistant.reasoning_delta'].includes(event.type) && typeof data.reasoningId === 'string') {
        const text = event.type === 'assistant.reasoning_delta' ? data.deltaContent : data.content;
        if (typeof text === 'string') upsert(`reasoning/${data.reasoningId}`, { kind: 'thinking', text }, sequences, event.type === 'assistant.reasoning_delta');
      }
      if (event.type === 'tool.execution_start' && typeof data.toolCallId === 'string' && typeof data.toolName === 'string') upsert(`tool/${data.toolCallId}`, {
        kind: 'tool', name: data.toolName, input: data.arguments, status: 'running',
      }, sequences);
      if (event.type === 'tool.execution_partial_result' && typeof data.toolCallId === 'string' && typeof data.partialOutput === 'string') {
        const previous = records.get(`${options.invocationId}/tool/${data.toolCallId}`);
        upsert(`tool/${data.toolCallId}`, { kind: 'tool', output: (previous?.output ?? '') + data.partialOutput }, sequences);
      }
      if (event.type === 'tool.execution_complete' && typeof data.toolCallId === 'string' && typeof data.success === 'boolean') {
        const result = obj(data.result), error = obj(data.error);
        const output = typeof result.detailedContent === 'string' ? result.detailedContent : typeof result.content === 'string' ? result.content : typeof error.message === 'string' ? error.message : undefined;
        upsert(`tool/${data.toolCallId}`, { kind: 'tool', output, status: data.success ? 'completed' : 'failed' }, sequences);
      }
    } else if (options.agent === 'opencode') {
      const part = obj(event.part), key = String(part.id ?? part.callID ?? `${part.messageID ?? 'message'}/${part.type ?? event.type}`);
      if (['text', 'reasoning'].includes(event.type) && typeof part.text === 'string') upsert(key, { kind: event.type === 'reasoning' ? 'thinking' : 'text', text: part.text }, sequences);
      if (['tool_use', 'tool_result'].includes(event.type)) {
        const tool = obj(part.state);
        upsert(`tool/${part.callID ?? key}`, { kind: 'tool', name: part.tool, input: tool.input,
          ...(typeof tool.output === 'string' ? { output: tool.output } : {}), status: state(tool.status ?? (event.type === 'tool_result' ? 'completed' : 'running')) }, sequences);
      }
    }
  };
  let activeClaude = 'message-0';
  const snapshots = () => structuredClone([...records.values()].sort((a, b) => a.sequence - b.sequence));
  return {
    push(entries: NodeOutputEntry[]): ConversationItem[] {
      for (const entry of entries) {
        if (seen.has(entry.sequence)) continue;
        seen.add(entry.sequence); lastSequence = Math.max(lastSequence, entry.sequence);
        const event = entry.event;
        if (event.type === 'transport.stdout' && typeof event.text === 'string') {
          if (!structured) upsert('stdout', { kind: 'text', text: event.text }, [entry.sequence], true);
          else {
            pending += event.text; pendingSequences.push(entry.sequence);
            let newline: number;
            while ((newline = pending.indexOf('\n')) >= 0) {
              parse(pending.slice(0, newline), pendingSequences);
              pending = pending.slice(newline + 1); pendingSequences = pending ? [entry.sequence] : [];
            }
          }
        } else if (['agent.progress', 'agent.result', 'agent.failed', 'task.failed', 'task.cancelled', 'task.completed'].includes(event.type)) {
          const result = obj(event.result);
          const text = event.message ?? result.summary ?? event.error ?? event.summary;
          if (typeof text === 'string') upsert('status', { kind: 'status', text,
            status: event.type === 'task.cancelled' ? 'cancelled' : ['agent.failed', 'task.failed'].includes(event.type) || result.ok === false ? 'failed'
              : ['agent.result', 'task.completed'].includes(event.type) ? 'completed' : state(event.state) }, [entry.sequence]);
        }
      }
      return snapshots();
    },
    finish(): ConversationItem[] {
      if (pending) { parse(pending, pendingSequences.length ? pendingSequences : [lastSequence], ''); pending = ''; pendingSequences = []; }
      return snapshots();
    },
    items: snapshots,
  };
}
