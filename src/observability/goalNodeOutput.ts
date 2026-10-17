import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { contentHash, type JsonObject, type WorkflowPlan, type WorkflowRunRecord } from '@nomi-ai/workflow';
import { FileWorkflowStore } from '@nomi-ai/workflow/node';
import { goalScope } from '../goal/configuration';
import { readNodeOutput, type NodeOutputPage } from './nodeOutput';

export interface GoalNodeOutputAttempt { attempt: number; ref: string; agent: string; model?: string; openedAt: number }
export interface GoalNodeOutputOptions { storeRoot: string; runId: string; nodePath: string; ref?: string; afterSequence?: number; limit?: number }
export interface GoalNodeOutputView {
  nodePath: string;
  attempts: GoalNodeOutputAttempt[];
  output?: NodeOutputPage;
  unavailable?: 'not-started' | 'not-recorded';
}

function runDirectory(storeRoot: string, runId: string): string {
  let directory = storeRoot;
  for (const component of ['goal-runs', contentHash(runId).slice(7, 39), 'tasks']) {
    directory = path.join(directory, component);
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Goal output path must not contain links');
  }
  return directory;
}

/** Read-only node selection. Failed attempts are discoverable from their opened events. */
export async function readGoalNodeOutput(options: GoalNodeOutputOptions): Promise<GoalNodeOutputView> {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(options.runId) || !options.nodePath || options.nodePath.length > 4096) throw new Error('Invalid goal node selection');
  if (!fs.existsSync(options.storeRoot)) throw new Error('Goal store does not exist');
  for (const component of ['', 'documents', 'artifacts', 'locks']) {
    const directory = component ? path.join(options.storeRoot, component) : options.storeRoot;
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Goal output requires an existing regular store');
  }
  const store = new FileWorkflowStore(options.storeRoot);
  const entry = await store.read(`goal-entry/${options.runId}`);
  if (!entry) throw new Error('Goal plan does not exist');
  const plan = (entry.value as JsonObject).plan as unknown as WorkflowPlan;
  if (!plan.workflows[plan.root]?.definition.nodes.some(node => node.name === options.nodePath)) throw new Error('Unknown goal node');
  const saved = await store.read(`runs/${options.runId}`);
  const run = saved?.value as unknown as WorkflowRunRecord | undefined;
  const attempts: GoalNodeOutputAttempt[] = [];
  for (const event of run?.events ?? []) {
    if (event.nodePath !== options.nodePath || event.type !== 'capability_event' || event.data?.type !== 'agent.output.opened') continue;
    const data = event.data;
    if (typeof data.ref !== 'string' || typeof data.agent !== 'string' || !Number.isSafeInteger(data.attempt) || Number(data.attempt) < 1
      || (data.model !== undefined && typeof data.model !== 'string')) throw new Error('Invalid persisted output reference');
    if (!attempts.some(attempt => attempt.ref === data.ref)) attempts.push({ attempt: Number(data.attempt), ref: data.ref, agent: data.agent,
      ...(data.model === undefined ? {} : { model: data.model as string }), openedAt: event.at });
  }
  if (!attempts.length) {
    if (options.ref) throw new Error('Output reference does not belong to this node');
    return { nodePath: options.nodePath, attempts, unavailable: run?.nodes[options.nodePath] ? 'not-recorded' : 'not-started' };
  }
  const selected = options.ref ? attempts.find(attempt => attempt.ref === options.ref) : attempts.at(-1);
  if (!selected) throw new Error('Output reference does not belong to this node');
  const output = readNodeOutput({ directory: path.join(runDirectory(store.root, options.runId), 'outputs'), ref: selected.ref,
    afterSequence: options.afterSequence, limit: options.limit });
  if (output.identity.runId !== options.runId || output.identity.nodePath !== options.nodePath || output.identity.attempt !== selected.attempt) throw new Error('Output identity does not match selected node');
  return { nodePath: options.nodePath, attempts, output };
}

/** Read a produced source artifact through its recorded manifest, never a caller-chosen host path. */
export async function readGoalNodeArtifact(options: GoalNodeOutputOptions & { artifactPath: string }) {
  const requested = goalScope(options.artifactPath);
  if (requested === '.') throw new Error('An artifact must identify a file');
  let page = await readGoalNodeOutput({ ...options, afterSequence: 0, limit: 1000 });
  if (!page.output) throw new Error('Node has no recorded output');
  const ref = page.attempts.find(attempt => attempt.ref === (options.ref ?? page.attempts.at(-1)!.ref))!.ref;
  let workspace: string | undefined, artifact: JsonObject | undefined;
  while (page.output.entries.length) {
    for (const entry of page.output.entries) if (entry.event.type === 'artifact.changes' && typeof entry.event.workspace === 'string' && Array.isArray(entry.event.files)) {
      const match = entry.event.files.find(file => !!file && typeof file === 'object' && !Array.isArray(file) && file.path === requested);
      if (match) { workspace = entry.event.workspace; artifact = match as JsonObject; }
    }
    page = await readGoalNodeOutput({ ...options, ref, afterSequence: page.output.nextSequence, limit: 1000 });
    if (!page.output) throw new Error('Node output disappeared');
  }
  if (!artifact || !workspace || !/^[a-f0-9]{16}-[a-f0-9]{16}\.workspace$/.test(workspace)) throw new Error('Artifact is not in the recorded manifest');
  if (artifact.action === 'deleted') return { path: requested, action: 'deleted' as const, content: null };
  if (!['created', 'modified'].includes(String(artifact.action)) || typeof artifact.afterHash !== 'string' || !/^[a-f0-9]{64}$/.test(artifact.afterHash)) throw new Error('Invalid artifact manifest');
  const root = path.resolve(runDirectory(fs.realpathSync(options.storeRoot), options.runId), workspace);
  let current = root;
  for (const component of ['', ...requested.split('/')]) {
    if (component) current = path.join(current, component);
    const stat = fs.lstatSync(current);
    if (stat.isSymbolicLink() || (current !== path.join(root, ...requested.split('/')) && !stat.isDirectory())) throw new Error('Artifact path must not contain links');
  }
  const stat = fs.lstatSync(current);
  if (!stat.isFile() || stat.size > 64 * 1024 * 1024 || stat.size !== artifact.size) throw new Error('Artifact changed or exceeds snapshot limits');
  const bytes = fs.readFileSync(current);
  if (createHash('sha256').update(bytes).digest('hex') !== artifact.afterHash) throw new Error('Artifact content changed after recording');
  let encoding: 'utf8' | 'base64' = 'utf8', content: string;
  try { content = new TextDecoder('utf-8', { fatal: true }).decode(bytes); if (content.includes('\0')) throw new Error('Binary artifact'); }
  catch { encoding = 'base64'; content = bytes.toString('base64'); }
  return { path: requested, action: artifact.action as 'created' | 'modified', encoding, content, size: bytes.length, hash: artifact.afterHash };
}
