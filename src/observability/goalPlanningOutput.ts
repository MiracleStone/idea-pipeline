import fs from 'node:fs';
import path from 'node:path';
import { contentHash, type JsonValue } from '@nomi-ai/workflow';
import { FileWorkflowStore } from '@nomi-ai/workflow/node';
import { validateAgentSelection, type AgentAdapter, type AgentSelection } from '../agentAdapter';
import { createNodeOutputJournal, readNodeOutput, type NodeOutputEvent } from './nodeOutput';
import type { GoalNodeOutputAttempt, GoalNodeOutputOptions, GoalNodeOutputView } from './goalNodeOutput';

export interface GoalPlanningRecord {
  formatVersion: 1; runId: string; goal: string; selection: AgentSelection;
  status: 'running' | 'completed' | 'failed' | 'cancelled'; startedAt: number;
  finishedAt?: number; error?: string; attempts: GoalNodeOutputAttempt[];
}
function checkRun(runId: string) { if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(runId)) throw new Error('Invalid planning run ID'); }
function outputDirectory(storeRoot: string, runId: string, create = false) {
  let current = path.resolve(storeRoot);
  for (const part of ['', 'goal-runs', contentHash(runId).slice(7, 39), 'planning', 'outputs']) {
    if (part) current = path.join(current, part);
    if (create) fs.mkdirSync(current, { recursive: true });
    const stat = fs.lstatSync(current);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Planning output path must not contain links');
  }
  return current;
}
export async function readGoalPlanningRecord(options: { storeRoot: string; runId: string }): Promise<GoalPlanningRecord | undefined> {
  checkRun(options.runId);
  for (const component of ['', 'documents', 'artifacts', 'locks']) {
    const stat = fs.lstatSync(component ? path.join(options.storeRoot, component) : options.storeRoot);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Planning reader requires an existing regular store');
  }
  const saved = await new FileWorkflowStore(options.storeRoot).read(`goal-planning/${options.runId}`);
  if (!saved) return;
  const record = saved.value as unknown as GoalPlanningRecord;
  if (!record || record.formatVersion !== 1 || record.runId !== options.runId || typeof record.goal !== 'string' || !record.goal.trim()
    || !['running', 'completed', 'failed', 'cancelled'].includes(record.status) || !Number.isSafeInteger(record.startedAt)
    || (record.finishedAt !== undefined && !Number.isSafeInteger(record.finishedAt)) || (record.error !== undefined && typeof record.error !== 'string') || !Array.isArray(record.attempts)) throw new Error('Corrupt goal planning record');
  validateAgentSelection(record.selection);
  for (const [index, attempt] of record.attempts.entries()) if (!attempt || attempt.attempt !== index + 1 || !/^o-[a-f0-9]{16}\.jsonl$/.test(attempt.ref)
    || typeof attempt.agent !== 'string' || !Number.isSafeInteger(attempt.openedAt) || (attempt.model !== undefined && typeof attempt.model !== 'string')) throw new Error('Corrupt planning attempt');
  return record;
}

/** Durable planning visibility precedes the first actual CLI invocation. */
export async function createGoalPlanningOutput(options: {storeRoot: string; runId: string; goal: string; selection: AgentSelection; startedAt?: number}) {
  checkRun(options.runId);
  if (!options.goal.trim()) throw new Error('Planning goal is required');
  const selection = validateAgentSelection(options.selection), store = new FileWorkflowStore(options.storeRoot), key = `goal-planning/${options.runId}`;
  const previous = await store.read(key);
  if (previous) throw new Error('Goal planning record already exists; use a new run ID');
  if (options.startedAt !== undefined && (!Number.isSafeInteger(options.startedAt) || options.startedAt < 0)) throw new Error('Invalid planning start time');
  const record: GoalPlanningRecord = { formatVersion: 1, runId: options.runId, goal: options.goal, selection, status: 'running', startedAt: options.startedAt ?? Date.now(), attempts: [] };
  let saved = await store.compareAndSwap(key, null, record as unknown as JsonValue);
  const persist = async () => { saved = await store.compareAndSwap(key, saved.revision, record as unknown as JsonValue); };
  const openAttempt = async (agent: string, model?: string, openedAt = Date.now()) => {
    if (!Number.isSafeInteger(openedAt) || openedAt < 0) throw new Error('Invalid planning attempt time');
    validateAgentSelection({ agent, ...(model === undefined ? {} : { model }) });
    const attempt = record.attempts.length + 1;
    const journal = createNodeOutputJournal({ directory: outputDirectory(store.root, options.runId, true), runId: options.runId, nodePath: '@planner', attempt });
    record.attempts.push({ attempt, ref: journal.ref, agent, ...(model === undefined ? {} : { model }), openedAt });
    try { await persist(); } catch (error) { journal.close(false); throw error; }
    return journal;
  };
  return {
    openAttempt,
    wrap: (adapter: AgentAdapter): AgentAdapter => ({ id: adapter.id, run: async input => {
      const journal = await openAttempt(adapter.id, input.model);
      let observerError: unknown;
      const append = (event: NodeOutputEvent) => { try { journal.append(event); } catch (error) { observerError ??= error; throw error; } };
      try {
        const result = await adapter.run({ ...input,
          onOutput: chunk => { append({ type: `transport.${chunk.stream}`, text: chunk.text }); input.onOutput?.(chunk); },
          log: text => { append({ type: 'agent.log', text }); input.log(text); },
          onProgress: progress => { append({ type: 'agent.progress', progress: progress as unknown as JsonValue }); input.onProgress?.(progress); },
        });
        if (observerError) throw observerError;
        append({ type: 'agent.result', result: result as unknown as JsonValue }); journal.close(!result.cleanupPending); return result;
      } catch (error) {
        try { if (!observerError) append({ type: 'task.failed', error: error instanceof Error ? error.message : String(error) }); }
        finally { journal.close(!observerError); }
        throw observerError ?? error;
      }
    } }),
    finish: async (status: 'completed' | 'failed' | 'cancelled', error?: string) => {
      record.status = status; record.finishedAt = Date.now(); if (error !== undefined) record.error = error; await persist();
    },
  };
}

export async function readGoalPlanningOutput(options: GoalNodeOutputOptions): Promise<GoalNodeOutputView> {
  if (options.nodePath !== '@planner') throw new Error('Unknown planning node');
  const record = await readGoalPlanningRecord(options);
  if (!record) throw new Error('Goal planning record does not exist');
  const attempts = record.attempts;
  const selected = options.ref ? attempts.find(item => item.ref === options.ref) : attempts.at(-1);
  if (!selected) { if (options.ref) throw new Error('Output reference does not belong to this node'); return { nodePath: '@planner', attempts, unavailable: 'not-started' }; }
  const output = readNodeOutput({ directory: outputDirectory(options.storeRoot, options.runId), ref: selected.ref, afterSequence: options.afterSequence, limit: options.limit });
  if (output.identity.runId !== options.runId || output.identity.nodePath !== '@planner' || output.identity.attempt !== selected.attempt) throw new Error('Planning output identity mismatch');
  return { nodePath: '@planner', attempts, output };
}
