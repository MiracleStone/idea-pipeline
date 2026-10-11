/**
 * Run-log writer.
 *
 * Each pipeline run streams to `ideas/in-progress/<id>.log`. On terminal
 * transition (done/failed) the runner moves the log next to the idea file.
 */

import fs from 'node:fs';
import path from 'node:path';

import { archivedLogFileFor, IDEAS_IN_PROGRESS, logFileFor } from './paths';

export interface RunLogger {
  log(line: string): void;
  /** Close the underlying stream. Safe to call multiple times. */
  close(): Promise<void>;
  /** Move the log next to the idea once it reaches a terminal state. */
  archive(state: 'done' | 'failed'): Promise<void>;
}

export function openRunLogger(ideaId: string): RunLogger {
  fs.mkdirSync(IDEAS_IN_PROGRESS, { recursive: true });
  const filePath = logFileFor(ideaId);
  const stream = fs.createWriteStream(filePath, { flags: 'a' });

  let closed = false;
  const writeLine = (line: string) => {
    if (closed) return;
    const ts = new Date().toISOString();
    stream.write(`[${ts}] ${line}\n`);
    process.stdout.write(`${line}\n`);
  };

  return {
    log: writeLine,
    close: () =>
      new Promise<void>((resolve) => {
        if (closed) {
          resolve();
          return;
        }
        closed = true;
        stream.end(() => resolve());
      }),
    archive: async (state) => {
      if (!closed) {
        await new Promise<void>((resolve) => {
          closed = true;
          stream.end(() => resolve());
        });
      }
      const target = archivedLogFileFor(ideaId, state);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      try {
        fs.renameSync(filePath, target);
      } catch {
        // If the rename fails (e.g. cross-device on some setups), fall back to copy + unlink.
        fs.copyFileSync(filePath, target);
        try {
          fs.unlinkSync(filePath);
        } catch {
          /* best-effort */
        }
      }
    },
  };
}
