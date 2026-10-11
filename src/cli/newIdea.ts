/** Author exactly one spark through a configured code-agent adapter. */

import fs from 'node:fs';
import path from 'node:path';

import type { PipelineAgentId } from '../agentAdapter';
import { promptOverride } from '../config';
import { IDEAS_OPEN, REPO_ROOT } from '../fs/paths';
import { serializeIdea } from '../schema/ideaSchema';
import { loadUserPreferences } from '../userPrefs';
import { getAgent, resolveAgent } from './run';

function snapshotIdeasOpen(): Set<string> {
  if (!fs.existsSync(IDEAS_OPEN)) return new Set();
  return new Set(fs.readdirSync(IDEAS_OPEN).filter((name) => name.endsWith('.md')));
}

function configuredAgent(explicit?: PipelineAgentId): PipelineAgentId {
  if (explicit !== undefined) return resolveAgent({ cliAgent: explicit, frontmatterAgent: undefined, prefsAgent: undefined });
  const preferences = loadUserPreferences();
  return resolveAgent({ cliAgent: explicit, frontmatterAgent: undefined, prefsAgent: preferences.defaultAgent });
}

export const AUTHOR_WORKER_ENV = 'NOMI_IDEA_PIPELINE_AUTHOR_WORKER';

export function buildAuthorPrompt(userRequest: string): string {
  const today = new Date().toISOString().slice(0, 10);
  const sections = [
    'You are already running as the idea pipeline author worker. The user selected pipeline creation before you were launched.',
    'Create the spark directly. Do not invoke ideas:new, idea-pipeline, or another agent; doing so would recursively launch another author worker.',
    'You are working in a repository that uses the Nomi idea schema.',
    'Add exactly one new file under ideas/open/.',
    `Today's date: ${today}.`,
    `User request: ${JSON.stringify(userRequest)}.`,
    'The frontmatter must contain id, title, type: spark, priority and labels.',
    'The body must contain # Idea and a concrete ## Why section.',
    'Do not add max_attempts or allow_pr; elevation owns those fields.',
    'Do not validate, commit, elevate or modify any other file.',
  ];
  const override = promptOverride('author');
  if (override) sections.push(`Repository prompt override: ${override}`);
  return sections.join(' ');
}

function slugify(value: string): string {
  const ascii = value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48);
  return ascii || 'mock-spark';
}

function writeMockSpark(userRequest: string): string {
  const date = new Date().toISOString().slice(0, 10);
  const id = `${date}-${slugify(userRequest)}`;
  const target = path.join(IDEAS_OPEN, `${id}.md`);
  if (fs.existsSync(target)) throw new Error(`idea already exists: ${id}`);
  fs.writeFileSync(target, serializeIdea({
    frontmatter: { id, title: userRequest.trim(), type: 'spark', priority: 2, labels: ['mock'], created: date },
    body: `# Idea\n\n${userRequest.trim()}\n\n## Why\n\nCaptured by the deterministic mock author fixture.\n`,
  }), 'utf8');
  return target;
}

export interface AuthorIdeaOptions {
  agent?: PipelineAgentId;
  model?: string;
  timeoutMs?: number;
}

export async function authorIdea(userRequest: string, options: AuthorIdeaOptions = {}): Promise<string> {
  if (!userRequest.trim()) throw new Error('ideas:new requires an idea description');
  if (process.env[AUTHOR_WORKER_ENV] === '1') {
    throw new Error(
      'nested ideas:new dispatch blocked: the active pipeline author worker must create the spark directly',
    );
  }
  fs.mkdirSync(IDEAS_OPEN, { recursive: true });
  const before = snapshotIdeasOpen();
  const agentId = configuredAgent(options.agent);
  if (agentId === 'mock') return writeMockSpark(userRequest);

  const agent = getAgent(agentId);
  process.stdout.write(`[ideas:new] launching ${agent.id} author...\n`);
  const result = await agent.run({
    stage: 'author',
    prompt: buildAuthorPrompt(userRequest.trim()),
    repoRoot: REPO_ROOT,
    timeoutMs: options.timeoutMs ?? 30 * 60 * 1000,
    attempt: 1,
    log: (line) => process.stdout.write(`  ${line}\n`),
    model: options.model,
    env: { [AUTHOR_WORKER_ENV]: '1' },
  });
  const created = [...snapshotIdeasOpen()].filter((name) => !before.has(name));
  if (!result.ok || created.length !== 1) {
    throw new Error(`${agent.id} created ${created.length} idea files; expected exactly one`);
  }
  const absolutePath = path.join(IDEAS_OPEN, created[0]!);
  process.stdout.write(`Spark saved: ${path.relative(REPO_ROOT, absolutePath)}\n`);
  return absolutePath;
}
