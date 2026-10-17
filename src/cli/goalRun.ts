import fs from 'node:fs';
import path from 'node:path';
import { parseGoalConfiguration } from '../goal/configuration';
import { runGoal } from '../goal/runGoal';
import { startWorkflowConsole, type WorkflowConsole } from '../console/server';
import { contentHash } from '@nomi-ai/workflow';
import { createAgentWorkflowPlanner } from '../workflowPlanner';
import { getLocalAgent } from '../adapters/local';

export async function runGoalCli(argv: string[]): Promise<number> {
  if (argv[0] !== 'run') throw new Error('Use goal run --goal-file <text> --config <operator.json> --store-root <directory> --run-id <id> [--plan-only] [--resume]');
  const flags: Record<string, string> = {}; let resume = false, planOnly = false, workflowNeedApproval = false;
  const reuseWorkflowFiles: string[] = [];
  for (let index = 1; index < argv.length; index++) {
    const flag = argv[index]!;
    if (flag === '--resume' && !resume) { resume = true; continue; }
    if (flag === '--plan-only' && !planOnly) { planOnly = true; continue; }
    if (flag === '--workflow-need-approval' && !workflowNeedApproval) { workflowNeedApproval = true; continue; }
    if (flag === '--reuse-workflow' && argv[index + 1] && !argv[index + 1]!.startsWith('--')) { reuseWorkflowFiles.push(path.resolve(argv[++index]!)); continue; }
    if (!['--goal-file', '--config', '--store-root', '--run-id'].includes(flag) || Object.hasOwn(flags, flag)
      || !argv[index + 1] || argv[index + 1]!.startsWith('--')) throw new Error('Invalid goal run options');
    flags[flag] = argv[++index]!;
  }
  for (const flag of ['--goal-file', '--config', '--store-root', '--run-id']) if (!flags[flag]) throw new Error(`goal run requires ${flag}`);
  const read = (file: string, maxBytes: number) => {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > maxBytes) throw new Error('Goal input must be a bounded regular file');
    return fs.readFileSync(file, 'utf8');
  };
  const configFile = path.resolve(flags['--config']!);
  const configuration = parseGoalConfiguration(JSON.parse(read(configFile, 1024 * 1024)), path.dirname(configFile));
  const controller = new AbortController(), handlers = new Map<NodeJS.Signals, () => void>();
  let viewer: WorkflowConsole | undefined;
  for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    const handler = () => controller.abort(new Error(`Goal received ${name}`)); handlers.set(name, handler); process.on(name, handler);
  }
  try {
    const result = await runGoal({ configuration, goal: read(path.resolve(flags['--goal-file']!), 400000), storeRoot: flags['--store-root']!,
      runId: flags['--run-id']!, resume, planOnly, workflowNeedApproval, reuseWorkflowFiles, signal: controller.signal,
      ...((reuseWorkflowFiles.length || resume) ? { reviewPlanner: createAgentWorkflowPlanner({ selection: configuration.planner, adapterFor: getLocalAgent,
        directory: path.join(path.resolve(flags['--store-root']!), 'goal-runs', contentHash(flags['--run-id']!).slice(7, 39), 'review-agent'), timeoutMs: configuration.planningTimeoutMs,
        log: line => console.log(JSON.stringify({ type: 'goal.review.agent', message: line })) }) } : {}),
      onWorkflowReady: async ({ review, compile }) => {
        if (review.approvalRequired) {
          viewer = await startWorkflowConsole({ storeRoot: flags['--store-root']!, runId: flags['--run-id']!, compileWorkflow: compile, signal: controller.signal });
          console.log(JSON.stringify({ type: 'goal.review.ready', url: viewer.url, approvalRequired: review.approvalRequired, revision: review.revision, sourceHash: review.sourceHash, planHash: review.plan.hash }));
        }
      },
      onEvent: event => console.log(JSON.stringify({ type: 'goal.event', event })) });
    console.log(JSON.stringify({ type: 'goal.result', runId: flags['--run-id'], status: result.run?.status ?? 'planned', yamlFile: result.yamlFile,
      rationaleFile: result.rationaleFile, planHash: result.plan.hash, output: result.run?.output ?? {}, ...(result.retrospectiveFile ? { retrospectiveFile: result.retrospectiveFile } : {}) }));
    return !result.run || result.run.status === 'succeeded' ? 0 : 1;
  } finally {
    if (controller.signal.aborted) await viewer?.close();
    if (!viewer || controller.signal.aborted) for (const [name, handler] of handlers) process.removeListener(name, handler);
  }
}
