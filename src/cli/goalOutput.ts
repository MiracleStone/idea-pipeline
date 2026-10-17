import { readGoalNodeOutput } from '../observability/goalNodeOutput';

export async function runGoalOutputCli(argv: string[]): Promise<number> {
  const flags: Record<string, string> = {};
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index]!, value = argv[index + 1];
    if (!['--store-root', '--run-id', '--node', '--ref', '--after', '--limit'].includes(flag) || Object.hasOwn(flags, flag) || !value || value.startsWith('--')) throw new Error('Invalid goal output options');
    flags[flag] = value;
  }
  for (const flag of ['--store-root', '--run-id', '--node']) if (!flags[flag]) throw new Error(`goal output requires ${flag}`);
  const integer = (flag: string) => {
    const value = flags[flag]; if (value === undefined) return undefined;
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error(`Invalid ${flag}`);
    return Number(value);
  };
  const result = await readGoalNodeOutput({ storeRoot: flags['--store-root']!, runId: flags['--run-id']!, nodePath: flags['--node']!,
    ref: flags['--ref'], afterSequence: integer('--after'), limit: integer('--limit') });
  console.log(JSON.stringify(result));
  return 0;
}
