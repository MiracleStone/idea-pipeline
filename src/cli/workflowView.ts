import { startWorkflowConsole } from '../console/server';

export async function runWorkflowViewCli(argv: string[]): Promise<number> {
  const flags: Record<string, string> = {};
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index]!, value = argv[index + 1];
    if (!['--store-root', '--run-id', '--port'].includes(flag) || Object.hasOwn(flags, flag) || !value || value.startsWith('--')) throw new Error('Use workflow view --store-root <directory> --run-id <id> [--port <number>]');
    flags[flag] = value;
  }
  if (!flags['--store-root'] || !flags['--run-id']) throw new Error('workflow view requires --store-root and --run-id');
  const port = flags['--port']; if (port !== undefined && !/^\d+$/.test(port)) throw new Error('Invalid console port');
  const controller = new AbortController(), handlers = new Map<NodeJS.Signals, () => void>();
  for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    const handler = () => controller.abort(new Error(`Console received ${name}`)); handlers.set(name, handler); process.on(name, handler);
  }
  let consoleServer: Awaited<ReturnType<typeof startWorkflowConsole>> | undefined;
  try {
    consoleServer = await startWorkflowConsole({ storeRoot: flags['--store-root']!, runId: flags['--run-id']!, ...(port === undefined ? {} : { port: Number(port) }), signal: controller.signal });
    console.log(`Workflow console: ${consoleServer.url}`);
    console.log('Read-only console. Press Ctrl+C to close.');
    if (!controller.signal.aborted) await new Promise<void>(resolve => controller.signal.addEventListener('abort', () => resolve(), { once: true }));
    return 0;
  } finally { await consoleServer?.close(); for (const [name, handler] of handlers) process.removeListener(name, handler); }
}
