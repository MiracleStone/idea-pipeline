import { runWorkflowMiniAppStdio } from '../console/miniApp';

export async function runWorkflowMiniAppCli(argv: string[]): Promise<number> {
  const flags: Record<string, string> = {};
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index]!, value = argv[index + 1];
    if (!['--store-root', '--run-id', '--console-url'].includes(flag) || Object.hasOwn(flags, flag) || !value || value.startsWith('--')) throw new Error('Use workflow mini-app --store-root <directory> --run-id <id>, or --console-url <trusted-loopback-url>');
    flags[flag] = value;
  }
  if (flags['--console-url']) {
    if (flags['--store-root'] || flags['--run-id']) throw new Error('Use either --console-url or --store-root/--run-id');
    await runWorkflowMiniAppStdio({ consoleUrl: flags['--console-url'] });
  } else {
    if (!flags['--store-root'] || !flags['--run-id']) throw new Error('workflow mini-app requires --store-root and --run-id');
    await runWorkflowMiniAppStdio({ storeRoot: flags['--store-root'], runId: flags['--run-id'] });
  }
  return 0;
}
