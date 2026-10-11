/**
 * Optional refine step — expands a sparse idea body using an AI call.
 *
 * When `refine_model` is set in the idea frontmatter the pipeline invokes the
 * agent adapter with that model and a lightweight prompt that instructs it to
 * write an expanded task description to `.refined-body.md`. The runner reads
 * that file, deletes it, then substitutes the expanded body before calling
 * `composePrompt`. The original idea file on disk is never modified.
 *
 * If `refine_model` is absent the step is a no-op and the original body is
 * returned unchanged.
 */

import fs from 'node:fs';
import path from 'node:path';

import type { AgentAdapter } from '../agentAdapter';
import type { ParsedIdea } from '../schema/ideaSchema';
import type { RunLogger } from '../fs/logging';
import { REPO_ROOT } from '../fs/paths';
import { promptOverride } from '../config';

const REFINED_BODY_FILE = '.refined-body.md';

function buildRefinePrompt(idea: ParsedIdea): string {
  const sections = [
    'You are a task-refinement assistant. Your only job is to expand the sparse',
    'idea body below into a detailed task description that a code agent can act on.',
    '',
    'Rules:',
    '- Write only the refined body as plain Markdown (no YAML frontmatter).',
    '- Preserve the ## Why section; expand it with concrete file paths,',
    '  implementation notes, and any relevant context.',
    '- Preserve any ## Verification or ## Acceptance section in place — do not',
    '  rename or restructure it; just sharpen the items if they are too vague.',
    '- Do NOT modify any source files in the repository.',
    '- Write the complete refined body to `.refined-body.md` at the repo root,',
    '  then stop immediately. Do nothing else.',
    '',
    '---',
    '',
    `# Idea: ${idea.frontmatter.title}`,
    '',
    idea.body.trim(),
  ];
  const override = promptOverride('refine');
  if (override) sections.push('', 'Repository prompt override:', override);
  return sections.join('\n');
}

export interface RefineResult {
  /** The expanded body, or the original body if refine was skipped or failed. */
  refinedBody: string;
  /** True when the body was successfully expanded by the refine agent. */
  wasRefined: boolean;
}

export async function refineIdeaBody(args: {
  adapter: AgentAdapter;
  idea: ParsedIdea;
  refineModel: string;
  timeoutMs: number;
  signal: AbortSignal;
  log: RunLogger;
  repoRoot?: string;
}): Promise<RefineResult> {
  const { adapter, idea, refineModel, timeoutMs, signal, log } = args;

  const repoRoot = args.repoRoot ?? REPO_ROOT;
  const refinedBodyPath = path.join(repoRoot, REFINED_BODY_FILE);

  // Clean up any leftover file from a previous run.
  if (fs.existsSync(refinedBodyPath)) fs.unlinkSync(refinedBodyPath);

  const prompt = buildRefinePrompt(idea);
  log.log(`[refine] invoking ${adapter.id} with model=${refineModel}`);

  const result = await adapter.run({
    stage: 'refine',
    prompt,
    repoRoot,
    timeoutMs,
    attempt: 1,
    log: log.log,
    signal,
    model: refineModel,
  });

  log.log(`[refine] agent: ${result.summary} (${result.durationMs}ms)`);

  if (!result.ok) {
    log.log('[refine] refine agent failed — using original body');
    if (fs.existsSync(refinedBodyPath)) fs.unlinkSync(refinedBodyPath);
    return { refinedBody: idea.body, wasRefined: false };
  }

  if (!fs.existsSync(refinedBodyPath)) {
    log.log('[refine] .refined-body.md not written by agent — using original body');
    return { refinedBody: idea.body, wasRefined: false };
  }

  const refinedBody = fs.readFileSync(refinedBodyPath, 'utf8');
  fs.unlinkSync(refinedBodyPath);
  log.log(`[refine] body expanded (${refinedBody.length} chars)`);
  return { refinedBody, wasRefined: true };
}
