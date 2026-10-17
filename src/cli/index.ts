import { commandList, ensureFolders } from './run';
import { runModelsCli } from './listModels';
import { runPreferencesCli } from '../userPrefs';
import { runStage, type StageName } from '../stageRunner';
import { runCleanupCli } from './cleanupWorktree';
import { runRemoteAgentStdio } from '../remote/stdio';
import { runRemoteCommandHelper } from '../remote/linkHelper';
import { runWorkflowRunCli } from './workflowRun';
import { runGoalCli } from './goalRun';
import { runGoalOutputCli } from './goalOutput';
import { runWorkflowViewCli } from './workflowView';
import { runWorkflowMiniAppCli } from './workflowMiniApp';

export async function runCli(argv: string[]): Promise<number> {
  if (['workflow', 'goal'].includes(argv[0] ?? '') && argv[1] === 'mini-app') return runWorkflowMiniAppCli(argv.slice(2));
  if (['workflow', 'goal'].includes(argv[0] ?? '') && argv[1] === 'view') return runWorkflowViewCli(argv.slice(2));
  if (argv[0] === 'goal' && argv[1] === 'output') return runGoalOutputCli(argv.slice(2));
  if (argv[0] === 'goal') return runGoalCli(argv.slice(1));
  if (argv[0] === 'workflow') return runWorkflowRunCli(argv.slice(1));
  if (argv[0] === 'remote-helper') {
    const values: Record<string, string> = {};
    for (let index = 1; index < argv.length; index += 2) {
      const name = argv[index]!, value = argv[index + 1];
      if (!['--config', '--store-root', '--workspace-root', '--lease-ms', '--poll-ms'].includes(name)
        || !value || value.startsWith('--') || name in values) throw new Error('Invalid remote helper options');
      values[name] = value;
    }
    for (const name of ['--config', '--store-root', '--workspace-root']) if (!values[name]) throw new Error('Use remote-helper --config <peer.json> --store-root <private-directory> --workspace-root <stages-directory>');
    const controller = new AbortController();
    const handlers = new Map<NodeJS.Signals, () => void>();
    for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
      const handler = () => controller.abort(new Error(`Remote helper received ${name}`)); handlers.set(name, handler); process.on(name, handler);
    }
    try {
      await runRemoteCommandHelper({ configFile: values['--config']!, storeRoot: values['--store-root']!, workspaceRoot: values['--workspace-root']!,
        signal: controller.signal, ...(values['--lease-ms'] ? { leaseMs: Number(values['--lease-ms']) } : {}),
        ...(values['--poll-ms'] ? { pollMs: Number(values['--poll-ms']) } : {}) });
      return 0;
    } finally { for (const [name, handler] of handlers) process.removeListener(name, handler); }
  }
  if (argv[0] === 'remote-agent') {
    const args = argv.slice(1);
    const rootIndex = args.indexOf('--workspace-root');
    if (!args.includes('--stdio') || rootIndex < 0 || !args[rootIndex + 1] || args[rootIndex + 1]!.startsWith('--')
      || args.length !== 3 || args.filter((arg) => arg === '--stdio').length !== 1) {
      throw new Error('Use remote-agent --stdio --workspace-root <temporary-directory-root>');
    }
    return runRemoteAgentStdio({ workspaceRoot: args[rootIndex + 1] });
  }
  if (argv[0] === 'cleanup') return runCleanupCli(argv.slice(1));
  ensureFolders();
  const [command = 'dispatch', ...args] = argv;
  if (command === 'list') {
    commandList(args.includes('--json'));
    return 0;
  }
  if (command === 'models') return runModelsCli(args);
  if (command === 'prefs') return runPreferencesCli(args);
  if (command === 'run') {
    const result = await runStage('dispatch', args);
    return result.exitCode ?? 0;
  }
  if (command === 'start') {
    const result = await runStage('start', args);
    if (args.includes('--json')) {
      console.log(JSON.stringify({
        ideaId: result.ideaId,
        title: result.title,
        location: result.startLocation,
        ideaPath: result.ideaPath,
        ideaRelativePath: result.ideaRelativePath,
        branch: result.branch,
        worktreePath: result.worktreePath,
        handoff: result.handoff,
      }, null, 2));
    }
    return result.exitCode ?? 0;
  }
  if (command === 'author' || command === 'elevate' || command === 'dispatch' || command === 'done') {
    const result = await runStage(command as StageName, args);
    if (command === 'done' && result.exitMessage) console.log(result.exitMessage);
    return result.exitCode ?? 0;
  }
  throw new Error(`unknown idea-pipeline command: ${command}`);
}
