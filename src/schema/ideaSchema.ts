/**
 * Idea file format: YAML frontmatter + markdown body.
 *
 * The frontmatter is the source of truth for queue state. This module is the
 * package-level field contract; repository skills may also inspect existing
 * idea files for local conventions.
 */

import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';

import type { CodeAgentId } from '../agentAdapter';
import { isCodeAgentId } from '../agentAdapter';

export type IdeaState = 'open' | 'in-progress' | 'done' | 'failed';

/**
 * `spark` — a raw idea captured quickly; not yet ready for the pipeline.
 *            Use the selected idea workflow to elevate it into a plan.
 * `plan`  — a concrete, executable specification; will be picked by auto:run-once.
 */
export type IdeaType = 'spark' | 'plan';

export interface IdeaFrontmatter {
  id: string;
  title: string;
  /** Whether this idea is a raw spark or an executable plan. Default: 'plan'. */
  type?: IdeaType;
  priority?: 1 | 2 | 3;
  labels?: string[];
  max_attempts?: number;
  allow_pr?: boolean;
  /** Optional model override passed to the agent CLI (e.g. `gpt-4.1`, `claude-sonnet-4-5`). Overridden by --model CLI flag. */
  model?: string;
  /** Optional code-agent override. CLI `--agent` overrides this; defaults to `codex`. */
  agent?: CodeAgentId;
  /** Optional model used for the refine step that expands the sparse idea body before the code agent runs. When absent the refine step is skipped. */
  refine_model?: string;
  created?: string;
  result?: IdeaResult;
  failure?: IdeaFailure;
  /**
   * Path of the e2e spec written by the agent, relative to the repo root.
   * Set automatically by the pipeline when the agent creates the spec.
   * Example: "ideas/done/2026-06-22-runtime-log-console/e2e.spec.ts"
   */
  e2e_spec?: string;
  /**
   * True once the spec (or key tests from it) have been promoted to
   * tests/e2e/specs/ as permanent regression tests.
   */
  e2e_promoted?: boolean;
}

export interface IdeaResult {
  /** Implementation is committed before delivery; only finalization marks done. */
  status: 'implemented' | 'done';
  branch: string;
  pr?: string | null;
  attempts: number;
  durationMs: number;
  startedAt: string;
  finishedAt: string;
}

export interface IdeaFailure {
  status: 'failed';
  reason: string;
  attempts: number;
  startedAt: string;
  finishedAt: string;
  lastErrorExcerpt?: string;
}

export interface ParsedIdea {
  frontmatter: IdeaFrontmatter;
  body: string;
}

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/;

export function parseIdea(source: string): ParsedIdea {
  const match = FRONTMATTER_RE.exec(source);
  if (!match) {
    throw new Error('Idea file is missing YAML frontmatter (--- ... ---) at top');
  }
  const [, frontRaw = '', bodyRaw = ''] = match;
  const fm = parseYaml(frontRaw) as IdeaFrontmatter | null;
  if (!fm || typeof fm !== 'object') {
    throw new Error('Idea frontmatter is empty or not an object');
  }
  if (typeof fm.id !== 'string' || fm.id.length === 0) {
    throw new Error('Idea frontmatter is missing required `id`');
  }
  if (typeof fm.title !== 'string' || fm.title.length === 0) {
    throw new Error('Idea frontmatter is missing required `title`');
  }
  if (fm.agent !== undefined && !isCodeAgentId(fm.agent)) {
    throw new Error('Idea frontmatter `agent` must be a code-agent identifier');
  }
  return { frontmatter: fm, body: bodyRaw };
}

export function serializeIdea(idea: ParsedIdea): string {
  const yaml = stringifyYaml(idea.frontmatter, { lineWidth: 0 }).trimEnd();
  const body = idea.body.startsWith('\n') ? idea.body : `\n${idea.body}`;
  return `---\n${yaml}\n---\n${body}`;
}

export function effectiveMaxAttempts(fm: IdeaFrontmatter): number {
  const n = fm.max_attempts;
  if (typeof n === 'number' && Number.isFinite(n) && n > 0) return Math.min(n, 10);
  return 4;
}

export function effectivePriority(fm: IdeaFrontmatter): 1 | 2 | 3 {
  const p = fm.priority;
  if (p === 1 || p === 2 || p === 3) return p;
  return 2;
}
