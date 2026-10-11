import fs from 'node:fs';
import path from 'node:path';

import { cloneJson, contentHash, canonicalJson, compileWorkflowPlan, executeWorkflowPlan, WorkflowRegistry,
  RemoteCliTemplateRegistry, type JsonObject, type JsonValue, type WorkflowPlan, type WorkflowRunEvent, type WorkflowRunRecord } from '@nomi-ai/workflow';
import { FileWorkflowStore } from '@nomi-ai/workflow/node';

import { createRemoteCliWorkflowCapability } from '../remoteCliWorkflow';
import { registerRemoteCliTemplates } from '../remoteCliTemplates';
import { createFleetCommandRouter, type FleetRunnerConfiguration, type FleetCommandRouterOptions } from '../remote/fleetRouting';
import { remoteLaunchCommand, type RemoteAgentTarget } from '../remote/remoteAdapter';
import { validateCommandInvocation } from '../remote/command';
import { parseRemoteAgentConfiguration } from '../remote/routing';

export interface WorkflowRunConfiguration {
  repoRoot: string;
  timeoutMs: number;
  allowedEffects: string[];
  maxConcurrency: number;
  runners: Record<string, FleetRunnerConfiguration>;
  templateFiles: string[];
}
export interface RunWorkflowFileOptions {
  yamlFile: string;
  configFile: string;
  inputFile: string;
  storeRoot: string;
  runId: string;
  resume?: boolean;
  signal?: AbortSignal;
  onEvent?: (event: WorkflowRunEvent) => void;
  /** Trusted injection for isolated transport and concurrency tests. */
  routerOptions?: FleetCommandRouterOptions;
}

function mapping(value: unknown, label: string): asserts value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`);
}
function keys(value: object, allowed: string[], label: string): void {
  for (const key of Object.keys(value)) if (!allowed.includes(key)) throw new Error(`${label}: unsupported field ${key}`);
}
function integer(value: unknown, fallback: number, maximum: number, label: string): number {
  const chosen = value ?? fallback;
  if (!Number.isSafeInteger(chosen) || Number(chosen) < 1 || Number(chosen) > maximum) throw new Error(`${label} must be an integer from 1 to ${maximum}`);
  return Number(chosen);
}
function strings(value: unknown, fallback: string[], label: string): string[] {
  if (value === undefined) return fallback;
  if (!Array.isArray(value) || value.length > 1000 || value.some(item => typeof item !== 'string' || !item.trim()) || new Set(value).size !== value.length) throw new Error(`${label} requires unique strings`);
  return value as string[];
}
function absolute(value: unknown, base: string, label: string): string {
  if (typeof value !== 'string' || !value.trim() || /[\r\n\0]/.test(value)) throw new Error(`${label} requires a filesystem path`);
  return path.resolve(base, value);
}
function target(value: unknown, base: string): RemoteAgentTarget {
  mapping(value, 'Remote target');
  const result = structuredClone(value) as unknown as RemoteAgentTarget;
  if (result.type === 'agent-link') {
    result.configFile = absolute(result.configFile, base, 'target.configFile');
    if (result.storeDir !== undefined) result.storeDir = absolute(result.storeDir, base, 'target.storeDir');
  }
  if (!['agent-link', 'command', 'ssh'].includes(result.type)) throw new Error('Unknown remote target type');
  remoteLaunchCommand(result);
  return parseRemoteAgentConfiguration({ targets: { workflow: result }, stages: {} }).targets.workflow!;
}

/** Operator configuration contains host routing; YAML carries only literal command data. */
export function parseWorkflowRunConfiguration(value: unknown, base = process.cwd()): WorkflowRunConfiguration {
  mapping(value, 'Workflow runner configuration');
  keys(value, ['repoRoot', 'timeoutMs', 'allowedEffects', 'maxConcurrency', 'runners', 'templateFiles'], 'Workflow runner configuration');
  const repoRoot = absolute(value.repoRoot ?? process.env.NOMI_IDEA_PIPELINE_REPO_ROOT ?? process.cwd(), base, 'repoRoot');
  const rawRunners = value.runners ?? { 'remote-cli': {} };
  mapping(rawRunners, 'runners');
  if (!Object.keys(rawRunners).length || Object.keys(rawRunners).length > 64) throw new Error('Configure between 1 and 64 remote CLI runners');
  const runners: Record<string, FleetRunnerConfiguration> = {};
  for (const [id, raw] of Object.entries(rawRunners)) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id) || ['__proto__', 'prototype', 'constructor'].includes(id)) throw new Error('Invalid remote CLI runner id');
    mapping(raw, `Runner ${id}`);
    keys(raw, ['target', 'targets', 'fleetURL', 'devices', 'fallback', 'waitMs', 'freshMs', 'pollMs', 'preflight', 'workspace'], `Runner ${id}`);
    const parsed = structuredClone(raw) as FleetRunnerConfiguration;
    if (raw.target !== undefined) parsed.target = target(raw.target, base);
    if (raw.targets !== undefined) {
      if (!Array.isArray(raw.targets) || !raw.targets.length || raw.targets.length > 1000) throw new Error(`Runner ${id}.targets must be a nonempty bounded array`);
      parsed.targets = raw.targets.map((candidate) => {
        mapping(candidate, 'Target candidate'); keys(candidate, ['deviceId', 'name', 'target', 'status', 'lastSeenAt'], 'Target candidate');
        for (const key of ['deviceId', 'name']) if (candidate[key] !== undefined && (typeof candidate[key] !== 'string' || !String(candidate[key]).trim())) throw new Error(`Invalid target ${key}`);
        if (candidate.lastSeenAt !== undefined && candidate.lastSeenAt !== null && (!Number.isSafeInteger(candidate.lastSeenAt) || Number(candidate.lastSeenAt) < 0)) throw new Error('Invalid target lastSeenAt');
        return { ...candidate, target: target(candidate.target, base) } as unknown as NonNullable<FleetRunnerConfiguration['targets']>[number];
      });
    }
    if (raw.preflight !== undefined) {
      mapping(raw.preflight, 'Preflight command');
      parsed.preflight = validateCommandInvocation({ ...raw.preflight, args: raw.preflight.args ?? [] });
    }
    for (const key of ['waitMs', 'freshMs', 'pollMs'] as const) if (raw[key] !== undefined) parsed[key] = integer(raw[key], 1, 86400000, key);
    if (raw.fleetURL !== undefined && typeof raw.fleetURL !== 'string') throw new Error('fleetURL must be a loopback origin');
    if (raw.devices !== undefined) parsed.devices = strings(raw.devices, [], 'devices');
    if (raw.workspace !== undefined) {
      mapping(raw.workspace, 'Runner workspace'); keys(raw.workspace, ['includePaths', 'maxBytes'], 'Runner workspace');
      parsed.workspace = {};
      if (raw.workspace.includePaths !== undefined) parsed.workspace.includePaths = strings(raw.workspace.includePaths, [], 'workspace.includePaths');
      if (raw.workspace.maxBytes !== undefined) parsed.workspace.maxBytes = integer(raw.workspace.maxBytes, 1, 64 * 1024 * 1024, 'workspace.maxBytes');
    }
    runners[id] = parsed;
  }
  return { repoRoot, timeoutMs: integer(value.timeoutMs, 600000, 86400000, 'timeoutMs'),
    maxConcurrency: integer(value.maxConcurrency, 2, 64, 'maxConcurrency'), runners,
    allowedEffects: strings(value.allowedEffects, ['process.execute', 'filesystem.write'], 'allowedEffects'),
    templateFiles: strings(value.templateFiles, [], 'templateFiles').map(file => absolute(file, base, 'templateFiles')) };
}

function readJson(file: string): JsonValue {
  if (fs.statSync(file).size > 16 * 1024 * 1024) throw new Error('Workflow JSON input exceeds the 16 MiB limit');
  return cloneJson(JSON.parse(fs.readFileSync(file, 'utf8')) as JsonValue);
}

/** Compile once, persist the immutable plan, and execute/resume a normal YAML workflow. */
export async function runWorkflowFile(options: RunWorkflowFileOptions): Promise<WorkflowRunRecord> {
  options.signal?.throwIfAborted();
  const configFile = path.resolve(options.configFile), configuration = parseWorkflowRunConfiguration(readJson(configFile), path.dirname(configFile));
  const input = readJson(path.resolve(options.inputFile)); mapping(input, 'Workflow input');
  const yaml = fs.readFileSync(path.resolve(options.yamlFile), 'utf8');
  const store = new FileWorkflowStore(options.storeRoot), registry = new WorkflowRegistry(store), templates = new RemoteCliTemplateRegistry(store);
  await registerRemoteCliTemplates(templates);
  for (const file of configuration.templateFiles) await templates.register(fs.readFileSync(file, 'utf8'));
  const resources: Record<string, number> = {};
  const capabilities = Object.entries(configuration.runners).map(([id, config]) => {
    const router = createFleetCommandRouter(config, options.routerOptions);
    const resource = `remote-cli-${id}`; resources[resource] = configuration.maxConcurrency;
    // The transport injection owns selection; this target only validates the trusted constructor contract.
    return createRemoteCliWorkflowCapability({ id, repoRoot: configuration.repoRoot, timeoutMs: configuration.timeoutMs,
      target: config.target ?? { type: 'command', command: process.execPath, args: [] }, resource, executeCommand: router.run });
  });
  const key = `workflow-entry/${contentHash(options.runId).slice(7)}`;
  const entry = await store.read(key);
  const sourceHash = contentHash(yaml), configHash = contentHash(canonicalJson(configuration as unknown as JsonValue)), inputHash = contentHash(canonicalJson(input));
  let plan: WorkflowPlan;
  if (options.resume) {
    if (!entry) throw new Error('No persisted workflow plan exists for this run id');
    mapping(entry.value, 'Persisted workflow entry');
    if (entry.value.formatVersion !== 1 || entry.value.sourceHash !== sourceHash || entry.value.configHash !== configHash || entry.value.inputHash !== inputHash) {
      throw new Error('Workflow YAML, operator configuration or input changed; use a new run id');
    }
    plan = entry.value.plan as unknown as WorkflowPlan;
  } else {
    if (entry) throw new Error('Workflow run id already has a persisted plan; use --resume or a new run id');
    plan = await compileWorkflowPlan(yaml, { registry, remoteCliTemplates: templates, capabilities,
      policy: { allowedEffects: configuration.allowedEffects } });
    await store.compareAndSwap(key, null, { formatVersion: 1, sourceHash, configHash, inputHash, plan: plan as unknown as JsonValue });
  }
  return executeWorkflowPlan({ plan, store, capabilities, input: input as JsonObject, runId: options.runId,
    maxConcurrency: configuration.maxConcurrency, resources, resume: options.resume, signal: options.signal, onEvent: options.onEvent });
}

export async function runWorkflowRunCli(argv: string[]): Promise<number> {
  if (argv[0] !== 'run' || !argv[1] || argv[1].startsWith('--')) throw new Error('Use workflow run <yaml> --config <operator.json> --input <input.json> --store-root <directory> --run-id <id> [--resume]');
  const flags: Record<string, string> = {}; let resume = false;
  for (let index = 2; index < argv.length; index++) {
    const flag = argv[index]!;
    if (flag === '--resume' && !resume) { resume = true; continue; }
    if (!['--config', '--input', '--store-root', '--run-id'].includes(flag) || flags[flag] !== undefined
      || !argv[index + 1] || argv[index + 1]!.startsWith('--')) throw new Error('Invalid workflow run options');
    flags[flag] = argv[++index]!;
  }
  for (const flag of ['--config', '--input', '--store-root', '--run-id']) if (!flags[flag]) throw new Error(`workflow run requires ${flag}`);
  const controller = new AbortController(), handlers = new Map<NodeJS.Signals, () => void>();
  for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    const handler = () => controller.abort(new Error(`Workflow received ${name}`)); handlers.set(name, handler); process.on(name, handler);
  }
  try {
    const result = await runWorkflowFile({ yamlFile: argv[1]!, configFile: flags['--config']!, inputFile: flags['--input']!,
      storeRoot: flags['--store-root']!, runId: flags['--run-id']!, resume, signal: controller.signal,
      onEvent: event => console.log(JSON.stringify({ type: 'workflow.event', event })) });
    console.log(JSON.stringify({ type: 'workflow.result', runId: result.id, status: result.status, output: result.output ?? {} }));
    return result.status === 'succeeded' ? 0 : 1;
  } finally { for (const [name, handler] of handlers) process.removeListener(name, handler); }
}
