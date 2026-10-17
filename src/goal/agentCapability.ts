import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { validateData, type WorkflowCapability, type JsonObject } from '@nomi-ai/workflow';
import { validateAgentSelection, type AgentSelection, type AgentAdapter } from '../agentAdapter';
import { getLocalAgent } from '../adapters/local';
import { bashClientCommand } from '../adapters/shellGuidance';
import type { CentralScheduler } from '../coordination/centralScheduler';
import { captureWorkspace, materializeWorkspace, diffWorkspace, applyWorkspaceChanges } from '../remote/workspace';
import { createNodeOutputJournal, type NodeOutputEvent } from '../observability/nodeOutput';

export interface CoordinatedAgentCapabilityOptions {
  id: string;
  selection: AgentSelection;
  repoRoot: string;
  timeoutMs: number;
  scheduler: CentralScheduler;
  sessionRoot: string;
  skillFile: string;
  clientFile: string;
  adapterFor?: (id: string) => AgentAdapter;
  capacity?: number;
  workspace?: { includePaths?: string[]; maxBytes?: number };
  requireVerification?: boolean;
}

/** Worker permissions remain host-owned; scopes are collaboration boundaries, not an OS sandbox. */
export function createCoordinatedAgentCapability(options: CoordinatedAgentCapabilityOptions): WorkflowCapability {
  const selection = validateAgentSelection(options.selection);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(options.id)) throw new Error('Invalid worker profile ID');
  if (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1) throw new Error('Worker timeout must be positive');
  if (options.capacity !== undefined && (!Number.isSafeInteger(options.capacity) || options.capacity < 1)) throw new Error('Worker capacity must be positive');
  const repoRoot = path.resolve(options.repoRoot), sessionRoot = path.resolve(options.sessionRoot);
  const skillFile = path.resolve(options.skillFile), clientFile = path.resolve(options.clientFile);
  const capability: WorkflowCapability = {
    id: options.id, version: '2', resource: `goal-agent-${options.id}`,
    description: `Run trusted local worker ${JSON.stringify(selection)} with central scheduler coordination; verification required: ${Boolean(options.requireVerification)}`,
    effects: ['filesystem.write', 'model.invoke', 'agent.message'],
    input: {
      type: 'object', required: ['task', 'writeScope', 'readOnly'], additionalProperties: false,
      properties: {
        task: { type: 'string', minLength: 1, maxLength: 128 * 1024 },
        writeScope: { type: 'array', items: { type: 'string', minLength: 1, maxLength: 4096 } },
        readOnly: { type: 'boolean' }, context: { type: 'object', additionalProperties: true },
        prompt: { type: 'object', additionalProperties: true },
        tools: { type: 'array', items: { type: 'string' } },
        produces: { type: 'array', items: { type: 'string' } },
      },
    },
    output: { type: 'object', required: ['summary', 'agent', 'outputRef', ...(options.requireVerification ? ['verified', 'evidence'] : [])], additionalProperties: false,
      properties: { summary: { type: 'string' }, agent: { type: 'string' }, model: { type: 'string' },
        outputRef: { type: 'string' },
        verified: { type: 'boolean' }, evidence: { type: 'array', items: { type: 'string' } } } },
    async execute(input, context) {
      const errors = validateData(input, capability.input, 'Coordinated worker input');
      if (errors.length) throw new Error(errors.join('; '));
      const scopes = (input.writeScope as string[]).map(scope => scope.replace(/\\/g, '/').replace(/\/$/, '').toLowerCase());
      if (scopes.some(scope => scope !== '.' && (scope.startsWith('/') || scope.includes(':') || scope.split('/').some(part => !part || part === '..')))) throw new Error('Invalid worker write scope');
      context.signal?.throwIfAborted();
      const adapter = (options.adapterFor ?? getLocalAgent)(selection.agent);
      if (adapter.id !== selection.agent) throw new Error('Worker resolver returned a different agent');
      const skill = fs.readFileSync(skillFile, 'utf8');
      const prompt = [
        `Task: ${input.task}`, `Task ID: ${context.nodePath}; attempt: ${context.attempt}`,
        `Write scope: ${JSON.stringify(input.writeScope)}; read only: ${input.readOnly}`,
        'Respect the write scope. Do not modify files outside it. Read-only tasks must not modify project files.',
        'These scopes are collaboration boundaries checked by the plan, not an OS sandbox.',
        'Do not commit, push, alter authorization, or invoke a different agent yourself. Use the central scheduler for messages.',
        'Write .nomi-task-result.json in the workspace as JSON {"summary":"Reviewable result","verified":true,"evidence":["Specific checks and results"]}.',
        'Every task may write this reserved report even when read-only or outside its write scope. It is retained as evidence and never delivered as project source.',
        ...(options.requireVerification ? ['Verification is mandatory: verify the goal, report verified:true only after successful checks, and include nonempty concrete evidence. Missing or unsuccessful verification fails this task.'] : []),
        `Dependency context: ${JSON.stringify(input.context ?? {})}`,
        ...(input.prompt !== undefined ? [`Workflow prompt: ${JSON.stringify(input.prompt)}`] : []),
        ...(input.tools !== undefined ? [`Workflow tools: ${JSON.stringify(input.tools)}`] : []),
        ...(input.produces !== undefined ? [`Expected outputs: ${JSON.stringify(input.produces)}`] : []),
        `Coordination skill: ${skillFile}`, `Client command: ${JSON.stringify(process.execPath)} ${JSON.stringify(clientFile)}`,
        ...(selection.agent === 'pi' ? [`Bash client command (ready to run in Pi's bash tool): ${bashClientCommand(process.execPath, clientFile)} status`,
          'The Client command line above encodes paths as JSON strings; it is not shell code. For send/inbox, replace only the final status argument in the Bash command.'] : []),
        'The client reads NOMI_AGENT_SESSION_FILE. Do not print or share the session token.', skill,
      ].join('\n');
      fs.mkdirSync(sessionRoot, { recursive: true });
      // Avoid deeply nested Windows cwd paths while keeping independent attempts.
      const name = `${createHash('sha256').update(JSON.stringify([context.runId, context.nodePath, context.attempt])).digest('hex').slice(0, 16)}-${randomUUID().replace(/-/g, '').slice(0, 16)}`;
      const sessionFile = path.join(sessionRoot, `${name}.session.json`);
      const workspace = path.join(sessionRoot, `${name}.workspace`);
      const baseline = captureWorkspace(repoRoot, options.workspace);
      if (baseline.files.some(file => file.path.toLowerCase() === '.nomi-task-result.json') || fs.existsSync(path.join(repoRoot, '.nomi-task-result.json'))) throw new Error('Workspace contains reserved task report path');
      materializeWorkspace(workspace, baseline);
      fs.writeFileSync(path.join(sessionRoot, `${name}.prompt.txt`), prompt, { flag: 'wx', mode: 0o600 });
      const journal = createNodeOutputJournal({ directory: path.join(sessionRoot, 'outputs'), runId: context.runId, nodePath: context.nodePath, attempt: context.attempt });
      const captureAbort = new AbortController();
      const signal = context.signal ? AbortSignal.any([context.signal, captureAbort.signal]) : captureAbort.signal;
      let captureFailure: Error | undefined, cleanupPending = false, processSettled = false;
      let recordedReport = false, recordedArtifacts = false;
      // These callbacks run inside stream listeners. Fail capture and cancel the
      // invocation without allowing a disk error to become an uncaught exception.
      const append = (event: NodeOutputEvent) => {
        if (captureFailure) return;
        try { journal.append(event); }
        catch (error) { captureFailure = error instanceof Error ? error : new Error(String(error)); captureAbort.abort(captureFailure); }
      };
      const retainReport = () => {
        const reportFile = path.join(workspace, '.nomi-task-result.json');
        const stat = fs.lstatSync(reportFile, { throwIfNoEntry: false });
        if (!stat) return undefined;
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 64 * 1024) throw new Error('Task report must be a regular JSON file under 64 KiB');
        const raw = fs.readFileSync(reportFile, 'utf8');
        if (!recordedReport) { append({ type: 'task.report.raw', text: raw }); recordedReport = true; }
        return raw;
      };
      const retainArtifacts = () => {
        const changes = diffWorkspace(workspace, baseline, options.workspace?.maxBytes).filter(change => change.path !== '.nomi-task-result.json');
        if (!recordedArtifacts) {
          append({ type: 'artifact.changes', workspace: `${name}.workspace`, files: changes.map(change => ({ path: change.path,
            action: change.file ? change.beforeHash === null ? 'created' : 'modified' : 'deleted', beforeHash: change.beforeHash,
            afterHash: change.file?.hash ?? null, size: change.file ? Buffer.byteLength(change.file.content, 'base64') : 0 })) });
          recordedArtifacts = true;
        }
        return changes;
      };
      try {
        context.emit({ type: 'agent.output.opened', ref: journal.ref, attempt: context.attempt, agent: selection.agent,
          ...(selection.model ? { model: selection.model } : {}) });
        append({ type: 'task.input', ...selection, task: String(input.task), readOnly: Boolean(input.readOnly), writeScope: input.writeScope as string[],
          context: input.context ?? {}, workspace: `${name}.workspace` });
        if (captureFailure) throw captureFailure;
        await options.scheduler.setTaskState(context.nodePath, 'running');
        const session = await options.scheduler.openSession(context.nodePath, context.attempt);
        fs.writeFileSync(sessionFile, JSON.stringify(session), { flag: 'wx', mode: 0o600 });
        // A thrown adapter cannot attest that its child process has stopped.
        cleanupPending = true;
        const result = await adapter.run({ repoRoot: workspace, isolatedWorkspace: true, prompt, timeoutMs: options.timeoutMs, attempt: context.attempt,
          model: selection.model, signal, env: { NOMI_AGENT_SESSION_FILE: sessionFile, NOMI_AGENT_COORDINATION: '1' },
          onOutput: chunk => append({ type: `transport.${chunk.stream}`, text: chunk.text }),
          log: message => { append({ type: 'agent.log', message }); context.emit({ type: 'agent.log', agent: selection.agent, message }); },
          onProgress: event => { append({ type: 'agent.progress', ...event }); context.emit({ type: 'agent.progress', agent: selection.agent, ...event }); },
        });
        cleanupPending = Boolean(result.cleanupPending);
        processSettled = !cleanupPending;
        append({ type: 'agent.result', result: JSON.parse(JSON.stringify(result)) });
        if (captureFailure) throw captureFailure;
        context.signal?.throwIfAborted();
        if (!result.ok || result.exitCode !== 0 || cleanupPending) throw new Error(`Worker ${selection.agent} failed: ${result.summary}`);
        let report: { summary: string; verified?: boolean; evidence?: string[] } | undefined;
        try {
          const rawReport = retainReport();
          if (rawReport === undefined) throw Object.assign(new Error('Task report absent'), { code: 'ENOENT' });
          const value: unknown = JSON.parse(rawReport);
          if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid task report');
          const candidate = value as Record<string, unknown>;
          if (Object.keys(candidate).some(key => !['summary', 'verified', 'evidence'].includes(key))
            || typeof candidate.summary !== 'string' || !candidate.summary.trim()
            || (candidate.verified !== undefined && typeof candidate.verified !== 'boolean')
            || (candidate.evidence !== undefined && (!Array.isArray(candidate.evidence) || candidate.evidence.some(item => typeof item !== 'string' || !item.trim())))) throw new Error('Invalid task report');
          report = candidate as typeof report;
        } catch (error) {
          if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
        }
        if (report) append({ type: 'task.report', report: JSON.parse(JSON.stringify(report)) });
        if (options.requireVerification && (!report || report.verified !== true || !report.evidence?.length)) throw new Error('Worker must provide successful verification with concrete evidence');
        const changes = retainArtifacts();
        // Changed file bytes live in this retained snapshot. The journal carries
        // the complete manifest, avoiding large binary payloads in run events.
        if (captureFailure) throw captureFailure;
        if (input.readOnly && changes.length) throw new Error('Read-only worker changed workspace files');
        for (const change of changes) {
          const file = change.path.toLowerCase();
          if (!scopes.some(scope => scope === '.' || file === scope || file.startsWith(`${scope}/`))) throw new Error(`Worker changed file outside write scope: ${change.path}`);
        }
        context.signal?.throwIfAborted();
        applyWorkspaceChanges(repoRoot, baseline, changes, { conflictScope: 'changed-files' });
        const summary = report?.summary ?? result.summary;
        await options.scheduler.setTaskState(context.nodePath, 'completed', summary);
        append({ type: 'task.completed', summary });
        if (captureFailure) throw captureFailure;
        return { ...selection, summary, outputRef: journal.ref, ...(report?.verified !== undefined ? { verified: report.verified } : {}),
          ...(report?.evidence !== undefined ? { evidence: report.evidence } : {}) } as JsonObject;
      } catch (error) {
        if (processSettled) {
          try { retainReport(); retainArtifacts(); }
          catch (artifactError) { append({ type: 'artifact.error', error: artifactError instanceof Error ? artifactError.message : String(artifactError) }); }
        }
        append({ type: context.signal?.aborted ? 'task.cancelled' : 'task.failed', error: error instanceof Error ? error.message : String(error) });
        await options.scheduler.setTaskState(context.nodePath, 'failed', error instanceof Error ? error.message : String(error));
        throw error;
      } finally {
        try { journal.close(processSettled && !captureFailure); }
        finally { if (!cleanupPending && fs.existsSync(sessionFile)) fs.unlinkSync(sessionFile); }
      }
    },
  };
  return capability;
}
