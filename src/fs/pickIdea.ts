/**
 * Pick the next idea to work on from `ideas/open/`.
 *
 * Sort order: priority asc (1 = high) → filename asc (stable, gives users
 * a predictable way to control order via filename prefix).
 */

import fs from 'node:fs';
import path from 'node:path';

import { effectivePriority, parseIdea, type ParsedIdea } from '../schema/ideaSchema';
import { inspectIdeaClaims } from './claimIdea';
import { IDEAS_OPEN } from './paths';

export interface OpenIdea {
  filePath: string;
  fileName: string;
  parsed: ParsedIdea;
}

export function listOpenIdeas(): OpenIdea[] {
  if (!fs.existsSync(IDEAS_OPEN)) return [];
  const entries = fs
    .readdirSync(IDEAS_OPEN, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith('.md'));

  const ideas: OpenIdea[] = [];
  for (const entry of entries) {
    const filePath = path.join(IDEAS_OPEN, entry.name);
    const source = fs.readFileSync(filePath, 'utf8');
    try {
      const parsed = parseIdea(source);
      // Skip sparks — only executable plans are eligible for the pipeline.
      if (parsed.frontmatter.type === 'spark') continue;
      ideas.push({ filePath, fileName: entry.name, parsed });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.warn(`[pickIdea] skipping ${entry.name}: ${message}`);
    }
  }

  ideas.sort((a, b) => {
    const pa = effectivePriority(a.parsed.frontmatter);
    const pb = effectivePriority(b.parsed.frontmatter);
    if (pa !== pb) return pa - pb;
    return a.fileName.localeCompare(b.fileName);
  });

  return ideas;
}

export function pickNextIdea(): OpenIdea | null {
  const all = listOpenIdeas();
  const claims = inspectIdeaClaims(all);
  return all.find((idea) => !claims.get(idea.parsed.frontmatter.id)?.claimed) ?? null;
}

/**
 * Locate any idea (spark or plan) in ideas/open/ by filename stem or
 * frontmatter id. Used by callers that need to distinguish spark vs plan
 * (e.g. the pipeline runner, which prompts the user to elevate sparks).
 */
export function findAnyIdeaById(id: string): OpenIdea | null {
  if (!fs.existsSync(IDEAS_OPEN)) return null;
  const normalizedId = id.replace(/\.md$/i, '').toLowerCase();
  const entries = fs
    .readdirSync(IDEAS_OPEN, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith('.md'));

  for (const entry of entries) {
    const fileName = entry.name.replace(/\.md$/i, '');
    const filePath = path.join(IDEAS_OPEN, entry.name);
    if (fileName === normalizedId) {
      const source = fs.readFileSync(filePath, 'utf8');
      try {
        return { filePath, fileName: entry.name, parsed: parseIdea(source) };
      } catch {
        return null;
      }
    }
    const source = fs.readFileSync(filePath, 'utf8');
    try {
      const parsed = parseIdea(source);
      if (parsed.frontmatter.id === normalizedId) {
        return { filePath, fileName: entry.name, parsed };
      }
    } catch {
      // skip unparseable files
    }
  }

  return null;
}

export function findIdeaById(id: string): OpenIdea | null {
  const hit = findAnyIdeaById(id);
  if (!hit) return null;
  if (hit.parsed.frontmatter.type === 'spark') {
    console.warn(`[pickIdea] "${hit.fileName}" is a spark — pipeline requires a plan. Use ideas:elevate first.`);
    return null;
  }
  return hit;
}
