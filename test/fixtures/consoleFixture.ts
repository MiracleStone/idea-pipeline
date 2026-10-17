import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { stringify } from 'yaml';
import { compileWorkflowPlan, contentHash, executeWorkflowPlan, WorkflowRegistry, type WorkflowCapability, type JsonValue } from '@nomi-ai/workflow';
import { FileWorkflowStore } from '@nomi-ai/workflow/node';
import { createNodeOutputJournal } from '../../src/observability/nodeOutput';

/** Offline records produced through the real workflow runtime and journals, never a model call. */
export async function createConsoleFixture(options: { storeRoot: string; runId?: string; gate?: (node: string, attempt: number, phase: 'before-tool' | 'tool-running' | 'text-updated') => Promise<void>; retry?: boolean }) {
  const runId = options.runId ?? 'console-fixture', store = new FileWorkflowStore(options.storeRoot), registry = new WorkflowRegistry(store);
  const directory = path.join(store.root, 'goal-runs', contentHash(runId).slice(7, 39), 'tasks');
  const refs = new Map<string, string[]>();
  const worker: WorkflowCapability = { id: 'worker', version: '1', description: 'Run trusted local worker {"agent":"codex","model":"offline-fixture"} with central scheduler coordination',
    input: { type: 'object' }, output: { type: 'object' }, execute: async (input, context) => {
      const journal = createNodeOutputJournal({ directory: path.join(directory, 'outputs'), runId, nodePath: context.nodePath, attempt: context.attempt });
      const history = refs.get(context.nodePath) ?? []; history.push(journal.ref); refs.set(context.nodePath, history);
      context.emit({ type: 'agent.output.opened', agent: 'codex', model: 'offline-fixture', ref: journal.ref, attempt: context.attempt });
      journal.append({ type: 'task.input', agent: 'codex', task: String(input.task ?? context.nodePath), model: 'offline-fixture' });
      const send = (event: unknown) => journal.append({ type: 'transport.stdout', text: `${JSON.stringify(event)}\n` });
      send({ type: 'item.completed', item: { id: 'think', type: 'reasoning', text: '公开测试摘要：检查任务输入，再运行相关验证。' } });
      send({ type: 'item.started', item: { id: 'message', type: 'agent_message', text: '正在处理' } });
      try {
        await options.gate?.(context.nodePath, context.attempt, 'before-tool');
        if (options.retry && context.nodePath === 'tests' && context.attempt === 1) {
          send({ type: 'item.completed', item: { id: 'tool', type: 'command_execution', command: 'fixture check', status: 'failed', exit_code: 1, aggregated_output: 'Expected 1 message\nReceived 2\nExit code: 1' } });
          journal.append({ type: 'transport.stderr', text: 'fixture first attempt failed\n' });
          throw new Error('fixture first attempt failed');
        }
        send({ type: 'item.started', item: { id: 'tool', type: 'command_execution', command: 'fixture check', status: 'in_progress', aggregated_output: '' } });
        await options.gate?.(context.nodePath, context.attempt, 'tool-running');
        send({ type: 'item.updated', item: { id: 'tool', type: 'command_execution', command: 'fixture check', status: 'in_progress', aggregated_output: 'PASS message order\n' } });
        send({ type: 'item.completed', item: { id: 'tool', type: 'command_execution', command: 'fixture check', status: 'completed', exit_code: 0, aggregated_output: 'PASS message order\nPASS reconnect\nExit code: 0' } });
        send({ type: 'item.updated', item: { id: 'message', type: 'agent_message', text: '正在处理重连，已收到前半段。' } });
        await options.gate?.(context.nodePath, context.attempt, 'text-updated');
        const complete = JSON.stringify({ type: 'item.completed', item: { id: 'message', type: 'agent_message', text: `已完成 ${context.nodePath} 的离线验收。雪🙂\n多行正文与原始工具结果均保留。` } });
        journal.append({ type: 'transport.stdout', text: complete.slice(0, 35) });
        journal.append({ type: 'transport.stdout', text: `${complete.slice(35)}\n` });
        const workspace = `${createHash('sha256').update(context.nodePath).digest('hex').slice(0,16)}-0123456789abcdef.workspace`, content = `artifact from ${context.nodePath}\n雪🙂`;
        fs.mkdirSync(path.join(directory, workspace), { recursive: true }); fs.writeFileSync(path.join(directory, workspace, 'source.txt'), content);
        journal.append({ type: 'artifact.changes', workspace, files: [{ path: 'source.txt', action: 'created', beforeHash: null, afterHash: createHash('sha256').update(content).digest('hex'), size: Buffer.byteLength(content) }] });
        journal.append({ type: 'agent.log', message: 'fixture log with exact whitespace\n  retained' });
        journal.append({ type: 'task.completed', summary: 'offline fixture completed' });
        return { agent: 'codex', model: 'offline-fixture', outputRef: journal.ref, summary: `checked ${context.nodePath}` };
      } catch (error) { journal.append({ type: 'task.failed', error: error instanceof Error ? error.message : String(error) }); throw error; }
      finally { journal.close(); }
    } };
  const nodes = [
    { name: 'spec', type: 'code', function: 'worker', brief: '接口约定', inputs: { task: { value: '确认消息接口与验收条件（离线验收 fixture）' } } },
    ...(['api', 'ui', 'tests'] as const).map(name => ({ name, type: 'code', function: 'worker', brief: { api: '服务端实现', ui: '界面实现', tests: '回归用例' }[name], depends_on: ['spec'], ...(name === 'tests' && options.retry ? { retry: { attempts: 1, backoff_ms: [0] } } : {}), inputs: { task: { value: `验收 ${name} 输出展示（离线 fixture）` } } })),
    { name: 'integrate', type: 'code', function: 'worker', brief: '集成与修复', depends_on: ['api', 'ui', 'tests'] },
    { name: 'verify', type: 'code', function: 'worker', brief: '最终验收', depends_on: ['integrate'] },
  ];
  const plan = await compileWorkflowPlan(stringify({ name: 'console-verification', version: '1', description: 'Workflow 控制台 · 离线验收 fixture', input: { type: 'object' }, output: { type: 'object' }, outputs: {}, nodes }), { registry, capabilities: [worker], policy: { allowedEffects: [] } });
  await store.compareAndSwap(`goal-entry/${runId}`, null, { formatVersion: 1, plan: plan as unknown as JsonValue });
  await store.compareAndSwap(`coordination/${runId}`, null, { formatVersion: 1, runId, tasks: {}, messages: [{ sequence: 1, from: 'api', to: 'ui', body: '离线 fixture：接口约定已就绪', type: 'report', at: Date.now() }] });
  return { storeRoot: options.storeRoot, runId, store, plan, refs, run: () => executeWorkflowPlan({ plan, store, runId, input: {}, capabilities: [worker], maxConcurrency: 3 }) };
}
