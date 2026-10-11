/**
 * GitHub Copilot CLI adapter.
 *
 * Spawns `copilot -p <prompt> --allow-all-tools --no-ask-user -s` so the CLI
 * runs unattended. The CLI inherits cwd; tool permissions are granted via
 * flags rather than interactive prompts.
 *
 * Auth: relies on the user already having logged in via `copilot` (token
 * lives in `~/.copilot/`). The pipeline does not handle auth.
 */

import { spawn } from 'node:child_process';

import type { AgentAdapter, AgentRunInput, AgentRunResult } from '../agentAdapter';
import { agentProcessSpawnOptions, controlAgentProcess } from './processControl';
import { resolveCliLaunch } from './cliTransport';

const COPILOT_BIN = 'copilot';

export const copilotAdapter: AgentAdapter = {
  id: 'copilot',
  async run(input: AgentRunInput): Promise<AgentRunResult> {
    const started = Date.now();
    if (input.signal?.aborted) {
      return { ok: false, exitCode: null, durationMs: Date.now() - started, summary: 'copilot cancelled before spawn' };
    }

    const args = [
      '-p',
      input.prompt,
      '--allow-all',     // = --allow-all-tools --allow-all-paths --allow-all-urls; pre-approves all tools for non-interactive mode
      '--no-auto-update',
      '-s',
      '--no-color',
      ...(input.model ? ['--model', input.model] : []),
    ];

    input.log(`[copilot] spawning ${COPILOT_BIN} (prompt ${input.prompt.length} chars)`);

    const env = { ...process.env, ...input.env, FORCE_COLOR: '0', CI: '1', COPILOT_ALLOW_ALL: '1' };
    const launch = resolveCliLaunch(COPILOT_BIN, ['@github/copilot'], env);
    const child = spawn(launch.command, [...launch.prefixArgs, ...args], {
      ...agentProcessSpawnOptions(),
      cwd: input.repoRoot,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
    });

    const control = controlAgentProcess(child, {
      signal: input.signal,
      timeoutMs: input.timeoutMs,
      onStop: (reason) => {
        input.log(reason === 'cancelled'
          ? '[copilot] abort signal received, killing child'
          : `[copilot] timeout after ${input.timeoutMs}ms, killing child`);
      },
    });

    // Detect the actual model from copilot's early startup output (before any file edits).
    // Matches known model families; copilot prints the model name before it starts working.
    const MODEL_RE = /\b(gpt-[\w.]+|claude-[\w.-]+|gemini-[\w.-]+|o\d+(?:-[\w]+)?|mistral-[\w.-]+)\b/i;
    let modelLogged = false;

    const writeToLog = (chunk: Buffer) => {
      for (const line of chunk.toString('utf8').split(/\r?\n/)) {
        if (line.length === 0) continue;
        input.log(`[copilot] ${line}`);
        if (!modelLogged) {
          const m = MODEL_RE.exec(line);
          if (m) {
            modelLogged = true;
            input.log(`[copilot] actual-model=${m[1]}`);
          }
        }
      }
    };
    child.stdout?.on('data', writeToLog);
    child.stderr?.on('data', writeToLog);

    const exit = await control.closed;
    const failure = exit.terminationError?.message
      ?? (exit.stopReason === 'timeout' ? `timeout after ${input.timeoutMs}ms` : exit.stopReason);
    return {
      ok: exit.exitCode === 0 && !exit.spawnError && !failure,
      exitCode: exit.exitCode,
      durationMs: Date.now() - started,
      summary: exit.spawnError ? `failed to spawn copilot: ${exit.spawnError.message}`
        : failure ? `copilot failed (${failure}, exit=${exit.exitCode})`
          : `copilot exited with code ${exit.exitCode}`,
      ...(exit.terminationError ? { cleanupPending: true } : {}),
    };
  },
};
