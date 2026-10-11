/**
 * Run the consumer-injected verification command (and optionally lint), capture output,
 * and return a structured pass/fail result the agent prompt can consume.
 */

import { spawn } from 'node:child_process';

export interface ValidationStep {
  name: 'validate' | 'lint';
  command: string;
  ok: boolean;
  exitCode: number | null;
  durationMs: number;
  /** Combined stdout + stderr, ANSI-stripped, tail-trimmed. */
  output: string;
}

export interface ValidationResult {
  ok: boolean;
  steps: ValidationStep[];
  /** First failing step, if any — convenient for prompts and logs. */
  firstFailure: ValidationStep | null;
}

const ANSI_RE = /\u001B\[[0-9;]*[A-Za-z]/g;
const IS_WINDOWS = process.platform === 'win32';
const NPM_CMD = IS_WINDOWS ? 'npm.cmd' : 'npm';
const MAX_OUTPUT_BYTES = 64 * 1024;

function stripAnsi(s: string): string {
  return s.replace(ANSI_RE, '');
}

function tail(s: string, maxBytes: number): string {
  if (s.length <= maxBytes) return s;
  return `... (output truncated, kept last ${maxBytes} bytes) ...\n${s.slice(-maxBytes)}`;
}

async function runCommand(
  name: ValidationStep['name'],
  command: string,
  opts: { cwd: string },
): Promise<ValidationStep> {
  const started = Date.now();
  return new Promise<ValidationStep>((resolve) => {
    // Windows: npm/copilot ship as .cmd shims; Node 20+ requires shell:true to spawn them.
    const child = spawn(command, {
      cwd: opts.cwd,
      env: { ...process.env, CI: '1', FORCE_COLOR: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: true,
    });

    let buf = '';
    const onChunk = (chunk: Buffer) => {
      buf += stripAnsi(chunk.toString('utf8'));
      if (buf.length > MAX_OUTPUT_BYTES * 4) {
        buf = tail(buf, MAX_OUTPUT_BYTES * 2);
      }
    };
    child.stdout?.on('data', onChunk);
    child.stderr?.on('data', onChunk);

    child.on('error', (err) => {
      resolve({
        name,
        command,
        ok: false,
        exitCode: null,
        durationMs: Date.now() - started,
        output: `failed to spawn npm: ${err.message}`,
      });
    });

    child.on('close', (code) => {
      resolve({
        name,
        command,
        ok: code === 0,
        exitCode: code,
        durationMs: Date.now() - started,
        output: tail(buf, MAX_OUTPUT_BYTES),
      });
    });
  });
}

export interface ValidateLoopOptions {
  cwd: string;
  command?: string;
  /** When true, also run `npm run lint`; lint warnings are not fatal. */
  runLint?: boolean;
}

export function resolveValidationCommand(command?: string): string {
  return command ?? process.env.NOMI_IDEA_PIPELINE_VALIDATE_COMMAND ?? 'npm run validate';
}

export async function runValidate(opts: ValidateLoopOptions): Promise<ValidationResult> {
  const steps: ValidationStep[] = [];

  const validateCommand = resolveValidationCommand(opts.command);
  const validateStep = await runCommand('validate', validateCommand, { cwd: opts.cwd });
  steps.push(validateStep);
  if (!validateStep.ok) {
    return { ok: false, steps, firstFailure: validateStep };
  }

  if (opts.runLint) {
    const lintStep = await runCommand('lint', `${NPM_CMD} run lint`, { cwd: opts.cwd });
    steps.push(lintStep);
    // Lint failures are reported but do not block (warnings-only is common).
  }

  return { ok: true, steps, firstFailure: null };
}

export function formatValidationFailure(failure: ValidationStep): string {
  return [
    `# Validation failed: \`${failure.command}\``,
    `Exit code: ${failure.exitCode ?? 'n/a'}  ·  duration: ${failure.durationMs}ms`,
    '',
    '```',
    failure.output.trim() || '(no output captured)',
    '```',
  ].join('\n');
}
