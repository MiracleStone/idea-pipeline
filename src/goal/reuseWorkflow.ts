import fs from 'node:fs';
import path from 'node:path';
import { stringify } from 'yaml';
import { canonicalJson, compileWorkflowPlan, contentHash, parseWorkflowDefinition, validateData, type JsonValue, type WorkflowCapability, type WorkflowDefinition, type WorkflowPlanPolicy, type WorkflowPlanner, type WorkflowRegistry, type WorkflowRunRecord } from '@nomi-ai/workflow';
import { scopeContains, type GoalConfiguration } from './configuration';
import { validateGoalWorkflow } from './validateGoalWorkflow';

export interface ReusableWorkflowSource { file: string; yaml: string; hash: string; definition: WorkflowDefinition }
/** Operator-selected files are read as data. No planner runs and no source file is modified. */
export function loadReusableWorkflows(files: string[], configuration: GoalConfiguration): ReusableWorkflowSource[] {
  if (!files.length || files.length > 32) throw new Error('Reuse requires 1 to 32 workflow files');
  const seen = new Set<string>();
  return files.map(file => {
    const absolute = path.resolve(file), stat = fs.lstatSync(absolute);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1_000_000) throw new Error('Reusable workflow must be a regular YAML file of at most 1 MB');
    const real = fs.realpathSync(absolute);
    if (seen.has(real.toLowerCase())) throw new Error('Duplicate reusable workflow file');
    seen.add(real.toLowerCase());
    const yaml = fs.readFileSync(absolute, 'utf8'), definition = parseWorkflowDefinition(yaml);
    validateGoalWorkflow(definition, configuration);
    return { file: real, yaml, hash: contentHash(yaml), definition };
  });
}

export async function compileReusableWorkflow(options: {
  sources: ReusableWorkflowSource[]; configuration: GoalConfiguration; registry: WorkflowRegistry;
  capabilities: WorkflowCapability[]; policy: WorkflowPlanPolicy;
}) {
  let source = composeReusableWorkflows(options.sources, options.configuration);
  const latest = await options.registry.store.read(reuseKey(options.sources, options.configuration));
  const value = latest?.value as { sourcesHash?: string; yamlRef?: string; file?: string; reviewKey?: string } | undefined;
  if (value?.sourcesHash === sourcesHash(options.sources) && typeof value.yamlRef === 'string' && typeof value.file === 'string') {
    const yaml = await options.registry.store.getArtifact(value.yamlRef);
    if (contentHash(yaml) !== value.yamlRef) throw new Error('Reusable workflow revision artifact hash mismatch');
    const review = value.reviewKey ? (await options.registry.store.read(value.reviewKey))?.value as unknown as WorkflowReview : undefined;
    if (!review || review.candidate?.yamlRef !== value.yamlRef) throw new Error('Reusable workflow revision is missing its review provenance');
    const executed = parseWorkflowDefinition(await options.registry.store.getArtifact(review.sourceHash));
    validateReviewContract(executed, parseWorkflowDefinition(yaml));
    source = { yaml, hash: contentHash(yaml), file: value.file, definition: parseWorkflowDefinition(yaml) };
  }
  validateGoalWorkflow(parseWorkflowDefinition(source.yaml), options.configuration);
  const plan = await compileWorkflowPlan(source.yaml, options);
  return { plan, source, yaml: source.yaml, rationale: `Reused operator-selected workflow ${source.file}; source ${source.hash}.` };
}

function sourcesHash(sources: ReusableWorkflowSource[]): string { return contentHash(canonicalJson(sources.map(source => ({ file: source.file, hash: source.hash })))); }
function reuseKey(sources: ReusableWorkflowSource[], configuration: GoalConfiguration): string {
  return `goal-reuse-latest/${contentHash(canonicalJson({ files: sources.map(source => source.file), configuration: configuration as unknown as JsonValue })).slice(7)}`;
}

/** Combine every selected DAG. Cross-file writes are ordered, disjoint files retain concurrency. */
export function composeReusableWorkflows(sources: ReusableWorkflowSource[], configuration: GoalConfiguration): ReusableWorkflowSource {
  if (!sources.length) throw new Error('No reusable workflows selected');
  if (sources.length === 1) return sources[0]!;
  const identity = contentHash(canonicalJson(sources.map(source => ({ file: source.file, hash: source.hash }))));
  const nodes: WorkflowDefinition['nodes'] = [], checks: string[] = [];
  const scopes = new Map<string, string[]>();
  for (const [index, source] of sources.entries()) {
    validateGoalWorkflow(source.definition, configuration);
    const prefix = `w${index + 1}-`, earlier = [...nodes], earlierChecks = [...checks];
    for (const original of source.definition.nodes) {
      const node = structuredClone(original);
      node.name = `${prefix}${original.name}`;
      node.depends_on = (original.depends_on ?? []).map(name => `${prefix}${name}`);
      for (const binding of Object.values(node.inputs ?? {})) if ('node' in binding) binding.node = `${prefix}${binding.node}`;
      const scope = (node.inputs!.writeScope as { value: string[] }).value;
      for (const previous of earlier) if (scope.some(a => (scopes.get(previous.name) ?? []).some(b => scopeContains(a, b) || scopeContains(b, a)))) node.depends_on.push(previous.name);
      // A later writer must not overwrite an earlier workflow's artifacts while
      // its read-only acceptance check is still consuming them.
      if (node.depends_on.some(name => earlier.some(previous => previous.name === name))) node.depends_on.push(...earlierChecks);
      node.depends_on = [...new Set(node.depends_on)];
      if (original.function === 'goal-verify') { node.function = configuration.verifier; checks.push(node.name); }
      scopes.set(node.name, scope); nodes.push(node);
    }
  }
  nodes.push({ name: 'verify-reused-workflows', type: 'code', function: 'goal-verify', depends_on: checks,
    inputs: { task: { value: 'Verify the complete authorized goal and all artifacts from every reused workflow. Run acceptance checks; produce verified:true and concrete evidence only after all checks pass.' },
      writeScope: { value: [] }, readOnly: { value: true } } });
  const definition: WorkflowDefinition = { name: `reused-${identity.slice(7, 23)}`, version: '1', description: `Composition of ${sources.length} operator-selected workflows`,
    input: { type: 'object', properties: { goal: { type: 'string' } }, required: ['goal'], additionalProperties: false },
    output: { type: 'object', properties: { result: { type: 'object' } }, required: ['result'], additionalProperties: false },
    outputs: { result: { node: 'verify-reused-workflows' } }, nodes };
  const yaml = stringify(definition);
  const parsed = parseWorkflowDefinition(yaml); validateGoalWorkflow(parsed, configuration);
  return { file: sources.map(source => source.file).join(', '), hash: contentHash(yaml), yaml, definition: parsed };
}

export interface WorkflowReview {
  formatVersion: 1; runId: string; runHash: string; sourceHash: string; planHash: string;
  status: WorkflowRunRecord['status']; evidence: string[]; findings: string[];
  candidate?: { yamlRef: string; file: string; hash: string; version: string; rationale: string; executionVerified: false };
  candidateError?: string;
}

function ancestors(definition: WorkflowDefinition, name: string, visited = new Set<string>()): Set<string> {
  for (const parent of definition.nodes.find(node => node.name === name)?.depends_on ?? []) {
    if (visited.has(parent)) continue;
    visited.add(parent); ancestors(definition, parent, visited);
  }
  return visited;
}

/** Automatic retrospectives may simplify ordering, never rewrite authorized task semantics. */
function validateReviewContract(previous: WorkflowDefinition, next: WorkflowDefinition): void {
  const contract = (definition: WorkflowDefinition) => {
    const { name: _name, version: _version, description: _description, nodes: _nodes, ...rest } = definition;
    return canonicalJson(rest as unknown as JsonValue);
  };
  if (contract(previous) !== contract(next)) throw new Error('Workflow review changes protected workflow contracts; edit the source and approve it explicitly');
  if (previous.nodes.length !== next.nodes.length) throw new Error('Workflow review changes protected task nodes');
  for (const node of previous.nodes) {
    const replacement = next.nodes.find(item => item.name === node.name);
    const { depends_on: _beforeDependencies, ...before } = node;
    const { depends_on: _afterDependencies, ...after } = replacement ?? {};
    if (!replacement || canonicalJson(before as unknown as JsonValue) !== canonicalJson(after as unknown as JsonValue)) {
      throw new Error(`Workflow review changes protected task contract for ${node.name}; preserve task, coordination, verification, capability and input bindings`);
    }
    if (canonicalJson([...ancestors(previous, node.name)].sort()) !== canonicalJson([...ancestors(next, node.name)].sort())) {
      throw new Error(`Workflow review changes required task ordering for ${node.name}; only redundant dependencies may be removed`);
    }
  }
}

/** Review immutable execution evidence, including failed/cancelled attempts. Candidates never overwrite source files. */
export async function reviewReusableWorkflow(options: {
  run: WorkflowRunRecord; source: ReusableWorkflowSource; configuration: GoalConfiguration;
  /** Original operator-selected files, used to invalidate revisions when their contents change. */
  sources?: ReusableWorkflowSource[];
  /** Revision initially selected for this run, before any operator-approved source edits. */
  baseSourceHash?: string;
  registry: WorkflowRegistry; capabilities: WorkflowCapability[]; directory: string;
  planner?: WorkflowPlanner; signal?: AbortSignal;
}): Promise<{ review: WorkflowReview; reviewFile: string }> {
  const { run, source, configuration, registry } = options;
  const baseSourceHash = options.baseSourceHash ?? source.hash;
  if (!/^sha256:[0-9a-f]{64}$/.test(baseSourceHash)) throw new Error('Invalid reusable workflow base source hash');
  if (run.status === 'running') throw new Error('Workflow review requires a terminal run');
  const definition = run.plan.workflows[run.plan.root]!.definition;
  if (source.hash !== run.plan.workflows[run.plan.root]!.yamlRef || contentHash(source.yaml) !== source.hash) throw new Error('Workflow review source does not match the executed plan');
  validateGoalWorkflow(definition, configuration);
  const runHash = contentHash(canonicalJson(run as unknown as JsonValue));
  const key = `goal-reviews/${runHash.slice(7)}`;
  const folder = path.join(path.resolve(options.directory), 'workflow-reviews', runHash.slice(7, 39));
  const reviewFile = path.join(folder, 'review.json');
  const existing = await registry.store.read(key);
  if (existing) return { review: existing.value as unknown as WorkflowReview, reviewFile };
  const review: WorkflowReview = { formatVersion: 1, runId: run.id, runHash, sourceHash: source.hash, planHash: run.plan.hash,
    status: run.status, evidence: [], findings: [] };
  const starts = run.events.filter(event => event.type === 'node_started');
  review.evidence.push(`Run ${run.id}: ${run.status}; ${run.events.length} committed events; ${starts.length} task attempts.`);
  for (const [name, record] of Object.entries(run.nodes)) {
    review.evidence.push(`${name}: ${record.status}, attempt ${record.attempt}${record.startedAt !== undefined && record.completedAt !== undefined ? `, ${Math.max(0, record.completedAt - record.startedAt)} ms` : ''}.`);
    if (record.status === 'failed') review.findings.push(`${name} failed: ${record.error ?? 'No error recorded'}. Fix the observed failure before changing task dependencies.`);
    if (record.attempt > 1) review.findings.push(`${name} required ${record.attempt} attempts; inspect retry causes and execution preconditions.`);
  }
  const verifier = definition.nodes.find(node => node.function === 'goal-verify')!;
  review.evidence.push(`Final verifier ${verifier.name}: ${run.nodes[verifier.name]?.status ?? 'not started'}; transitively covers ${ancestors(definition, verifier.name).size} tasks.`);
  if (run.nodes[verifier.name]?.status !== 'completed') review.findings.push('Final acceptance verification did not complete; the run is not evidence of a successful optimization.');
  let peak = 0;
  const intervals = Object.values(run.nodes).filter(record => record.startedAt !== undefined && record.completedAt !== undefined);
  for (const record of intervals) peak = Math.max(peak, intervals.filter(other => other.startedAt! <= record.startedAt! && other.completedAt! > record.startedAt!).length);
  review.evidence.push(`Observed overlapping latest task attempts: ${peak}; configured concurrency ${configuration.maxConcurrency}.`);
  const candidate = structuredClone(definition);
  let redundant = 0;
  for (const node of candidate.nodes) {
    const dependencies = node.depends_on ?? [];
    const filtered = dependencies.filter(parent => !dependencies.some(other => other !== parent && ancestors(definition, other).has(parent)));
    redundant += dependencies.length - filtered.length;
    if (node.depends_on) node.depends_on = filtered;
  }
  if (redundant) review.findings.push(`${redundant} transitive redundant dependency edges can be removed while preserving every task's ancestor set and execution order.`);
  const serialPairs: string[] = [];
  for (const node of definition.nodes.filter(item => item.function !== 'goal-verify')) {
    for (const parent of node.depends_on ?? []) if (definition.nodes.find(item => item.name === parent)?.function !== 'goal-verify') serialPairs.push(`${parent} → ${node.name}`);
  }
  if (serialPairs.length) review.findings.push(`Review required serial task boundaries: ${serialPairs.join(', ')}. A dependency may encode data or snapshot ordering even when write scopes differ.`);
  fs.mkdirSync(folder, { recursive: true });
  let rationale = '';
  try {
    let yaml: string | undefined;
    if (options.planner && !options.signal?.aborted) {
      const proposal = await options.planner.plan({ task: `Review and optimize the reusable workflow after run ${run.id}.`, input: { review: review as unknown as JsonValue, authorizedGoal: run.input.goal ?? '' },
        constraints: ['Return a complete goal workflow with the same authorized objective, capability profiles and write grants. Preserve final acceptance verification.',
          'The input and output schemas are caller contracts. Preserve them; an input field such as goal must not be removed merely because no node directly references it. The caller will pass the same authorized input on the next execution.',
          'Each node contract is protected: copy every node field and input binding exactly, including task text, coordinator status/send/inbox steps, acceptance checks, capability, writeScope, readOnly, context and report instructions. Do not add, remove or rename nodes. Change only workflow name/version/description, node display order, or redundant depends_on edges while preserving every node ancestor set. Describe task improvements as operator suggestions in rationale for an explicit source edit and approval; do not apply them to the automatic candidate.',
          'Each worker attempt runs in its own isolated workspace. The reserved .nomi-task-result.json is private to that attempt and never delivered as project source. It is not a shared file or a write conflict. Coordinator calls explicitly required by a task are part of acceptance, even if the goal summary only lists artifacts.',
          'Base changes on recorded execution evidence. Do not remove a data, snapshot or required ordering dependency merely because write scopes differ. Do not change external credentials or providers.',
          'Explain every changed dependency and task in rationale. The candidate has not executed and must not claim performance improvement.'],
        policy: run.plan.policy, capabilities: options.capabilities.map(({ execute: _execute, ...metadata }) => metadata), workflows: [], diagnostics: [],
        previousYaml: await registry.store.getArtifact(run.plan.workflows[run.plan.root]!.yamlRef), signal: options.signal });
      if (!proposal || typeof proposal.yaml !== 'string' || typeof proposal.rationale !== 'string' || proposal.rationale.length > 20_000) throw new Error('Review planner must return YAML and bounded rationale');
      yaml = proposal.yaml; rationale = proposal.rationale;
    } else if (redundant) { yaml = stringify(candidate); rationale = 'Remove only transitive redundant edges; preserve reachability, all node contracts, scopes and verification.'; }
    if (yaml) {
      const next = parseWorkflowDefinition(yaml);
      next.name = definition.name;
      next.version = `review-${runHash.slice(7, 23)}`;
      validateGoalWorkflow(next, configuration);
      const inputErrors = validateData(run.input, next.input, 'Reusable workflow candidate input');
      if (inputErrors.length) throw new Error(inputErrors.join('\n'));
      validateReviewContract(definition, next);
      yaml = stringify(next);
      await compileWorkflowPlan(yaml, { registry, capabilities: options.capabilities, policy: run.plan.policy });
      await registry.register(yaml);
      const file = path.join(folder, 'workflow.yaml');
      fs.writeFileSync(file, yaml, { flag: 'wx', mode: 0o600 });
      review.candidate = { yamlRef: await registry.store.putArtifact(yaml), file, hash: contentHash(yaml), version: next.version, rationale, executionVerified: false };
    }
  } catch (error) {
    review.candidateError = error instanceof Error ? error.message : String(error);
    if (rationale.trim()) review.findings.push(`Rejected proposal rationale (unverified): ${rationale}`);
  }
  fs.writeFileSync(reviewFile, JSON.stringify(review, null, 2), { flag: 'wx', mode: 0o600 });
  await registry.store.compareAndSwap(key, null, review as unknown as JsonValue);
  if (review.candidate) {
    const sources = options.sources ?? [source], latestKey = reuseKey(sources, configuration);
    const latest = await registry.store.read(latestKey);
    const pointer = latest?.value as { sourcesHash?: string; yamlRef?: string } | undefined;
    const unchanged = sources.every(original => {
      try { return contentHash(fs.readFileSync(original.file, 'utf8')) === original.hash; } catch { return false; }
    });
    // A slow review of an older revision cannot roll back a newer lineage.
    if (unchanged && (!pointer || pointer.sourcesHash !== sourcesHash(sources) || pointer.yamlRef === baseSourceHash)) {
      await registry.store.compareAndSwap(latestKey, latest?.revision ?? null, { sourcesHash: sourcesHash(sources),
        yamlRef: review.candidate.yamlRef, file: review.candidate.file, reviewKey: key, executionVerified: false });
    }
  }
  return { review, reviewFile };
}
