/**
 * Compose the prompt sent to the code agent.
 *
 * The full prompt is concatenated from:
 *   1. Static base instructions (`prompts/base.md`)
 *   2. Idea body (markdown after frontmatter)
 *   3. (retry only) Previous validation failure log
 *
 * Kept as a separate module so adapters can stay dumb (just spawn a CLI).
 */

import fs from 'node:fs';
import path from 'node:path';

import type { ParsedIdea } from './schema/ideaSchema';
import { formatValidationFailure, type ValidationStep } from './code-ops/validateAndRepair';
import { promptOverride } from './config';

const BASE_PROMPT_PATH = path.join(__dirname, 'prompts', 'base.md');

export interface ComposePromptInput {
  idea: ParsedIdea;
  attempt: number;
  previousFailure: ValidationStep | null;
}

export function composePrompt(input: ComposePromptInput): string {
  const base = fs.readFileSync(process.env.NOMI_IDEA_PIPELINE_BASE_PROMPT ? path.resolve(process.env.NOMI_IDEA_PIPELINE_BASE_PROMPT) : BASE_PROMPT_PATH, 'utf8').trimEnd();
  const fm = input.idea.frontmatter;
  const sections: string[] = [
    base,
    '',
    '---',
    '',
    `# Idea: ${fm.title}`,
    `id: \`${fm.id}\`  ·  attempt ${input.attempt} of ${fm.max_attempts ?? 4}`,
    '',
    input.idea.body.trim(),
  ];

  const override = promptOverride('dispatch');
  if (override) sections.push('', '## Repository prompt override', '', override);

  if (input.previousFailure) {
    sections.push(
      '',
      '---',
      '',
      '## Previous validation failure',
      '',
      'Your last attempt produced these errors. Make the smallest change that',
      'fixes them without reverting the rest of your previous edits.',
      '',
      formatValidationFailure(input.previousFailure),
    );
  }

  sections.push(
    '',
    '---',
    '',
    'When done, write `.commit-summary.md` at the repo root in the format the',
    'base prompt describes, then stop.',
  );

  return sections.join('\n');
}
