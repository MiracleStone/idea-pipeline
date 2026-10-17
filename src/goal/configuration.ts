import fs from 'node:fs';
import path from 'node:path';
import { validateAgentSelection, type AgentSelection } from '../agentAdapter';

export interface GoalAgentProfile extends AgentSelection { capacity: number }
export interface GoalConfiguration {
  repoRoot: string;
  planner: AgentSelection;
  agents: Record<string, GoalAgentProfile>;
  verifier: string;
  maxConcurrency: number;
  timeoutMs: number;
  planningTimeoutMs: number;
  maxPlanningAttempts: number;
  allowedWritePaths: string[];
  constraints: string[];
  workspace: { includePaths?: string[]; maxBytes: number };
}

function object(value: unknown, label: string): asserts value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`);
}
function fields(value: object, allowed: string[], label: string): void {
  for (const name of Object.keys(value)) if (!allowed.includes(name)) throw new Error(`${label}: unsupported field ${name}`);
}
function integer(value: unknown, fallback: number, maximum: number, label: string): number {
  const chosen = value ?? fallback;
  if (!Number.isSafeInteger(chosen) || Number(chosen) < 1 || Number(chosen) > maximum) throw new Error(`${label} must be an integer from 1 to ${maximum}`);
  return Number(chosen);
}

/** Literal repository-relative file/directory scopes, never globs or executable data. */
export function goalScope(value: unknown): string {
  if (value === '.') return '.';
  if (typeof value !== 'string' || !value || value.length > 4096 || /[\\\x00-\x1f<>:"|?*]/.test(value)
    || value.startsWith('/') || value.split('/').some(part => !part || part === '.' || part === '..' || /[. ]$/.test(part)
      || /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part))) throw new Error('Invalid goal write scope');
  if (value.split('/').some(part => ['.git', 'node_modules', 'generated', '.codex', '.ssh', '.aws'].includes(part.toLowerCase())
    || (/^\.env(?:\.|$)/i.test(part) && !/(?:^|\.)example(?:\.|$)/i.test(part)))) throw new Error('Excluded goal write scope');
  return value;
}
export function scopeContains(parent: string, child: string): boolean {
  const outer = parent.toLowerCase(), inner = child.toLowerCase();
  return outer === '.' || inner === outer || inner.startsWith(`${outer}/`);
}
function paths(value: unknown, fallback: string[], label: string): string[] {
  const chosen = value ?? fallback;
  if (!Array.isArray(chosen) || !chosen.length || chosen.length > 256) throw new Error(`${label} requires 1 to 256 paths`);
  const result = chosen.map(goalScope);
  if (new Set(result.map(item => item.toLowerCase())).size !== result.length) throw new Error(`${label} requires unique paths`);
  return result;
}

/** Provider/model choices and filesystem grants are operator-owned, outside generated YAML. */
export function parseGoalConfiguration(value: unknown, base = process.cwd()): GoalConfiguration {
  object(value, 'Goal configuration');
  fields(value, ['repoRoot', 'planner', 'agents', 'verifier', 'maxConcurrency', 'timeoutMs', 'planningTimeoutMs',
    'maxPlanningAttempts', 'allowedWritePaths', 'constraints', 'workspace'], 'Goal configuration');
  if (typeof value.repoRoot !== 'string' || !value.repoRoot.trim() || /[\x00-\x1f]/.test(value.repoRoot)) throw new Error('Goal repoRoot requires a path');
  const repoRoot = fs.realpathSync(path.resolve(base, value.repoRoot));
  if (!fs.statSync(repoRoot).isDirectory()) throw new Error('Goal repoRoot must be a directory');
  const planner = validateAgentSelection(value.planner);
  object(value.agents, 'Goal agents');
  if (!Object.keys(value.agents).length || Object.keys(value.agents).length > 64) throw new Error('Configure 1 to 64 goal agent profiles');
  const agents: Record<string, GoalAgentProfile> = {};
  for (const [id, profile] of Object.entries(value.agents)) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id) || ['__proto__', 'prototype', 'constructor', 'goal-verify'].includes(id)) throw new Error('Invalid goal profile id');
    object(profile, `Profile ${id}`); fields(profile, ['agent', 'model', 'capacity'], `Profile ${id}`);
    agents[id] = { ...validateAgentSelection({ agent: profile.agent, ...(profile.model !== undefined ? { model: profile.model } : {}) }),
      capacity: integer(profile.capacity, 1, 64, 'Profile capacity') };
  }
  if (typeof value.verifier !== 'string' || !Object.hasOwn(agents, value.verifier)) throw new Error('verifier must name a configured agent profile');
  const constraints = value.constraints ?? [];
  if (!Array.isArray(constraints) || constraints.length > 40 || constraints.some(item => typeof item !== 'string' || item.length > 10000)) throw new Error('Goal constraints require bounded strings');
  const workspace = value.workspace ?? {}; object(workspace, 'Goal workspace'); fields(workspace, ['includePaths', 'maxBytes'], 'Goal workspace');
  const includePaths = workspace.includePaths === undefined ? undefined : paths(workspace.includePaths, [], 'workspace.includePaths');
  if (includePaths?.includes('.')) throw new Error('Omit includePaths to capture the whole repository');
  return { repoRoot, planner, agents, verifier: value.verifier,
    maxConcurrency: integer(value.maxConcurrency, 4, 64, 'maxConcurrency'),
    timeoutMs: integer(value.timeoutMs, 600000, 86400000, 'timeoutMs'),
    planningTimeoutMs: integer(value.planningTimeoutMs, 300000, 86400000, 'planningTimeoutMs'),
    maxPlanningAttempts: integer(value.maxPlanningAttempts, 3, 10, 'maxPlanningAttempts'),
    allowedWritePaths: paths(value.allowedWritePaths, ['.'], 'allowedWritePaths'), constraints: constraints as string[],
    workspace: { ...(includePaths ? { includePaths } : {}), maxBytes: integer(workspace.maxBytes, 64 * 1024 * 1024, 64 * 1024 * 1024, 'workspace.maxBytes') } };
}
