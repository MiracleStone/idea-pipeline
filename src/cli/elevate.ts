/**
 * Elevate a spark idea into a concrete plan.
 *
 * Reads an existing spark file from ideas/open/, runs a refine agent to
 * expand the sparse body into detailed ## Why, ## Verification and implementation
 * notes, then updates the file with type: plan, max_attempts, allow_pr,
 * and an optional execution model.
 *
 * Usage:
 *   npm run ideas:elevate -- "ideas/open/2026-06-16-some-spark.md"
 *   npm run ideas:elevate                          # prompts to pick a spark
 *   npm run ideas:elevate -- --auto                 # pick the first spark
 *
 * Output:
 *   The same .md file is updated in place with type: plan + refined body.
 */

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

import type { AgentAdapter, PipelineAgentId } from '../agentAdapter';
import { isPipelineAgentId } from '../agentAdapter';
import { parseIdea, serializeIdea } from '../schema/ideaSchema';
import {
  getModels,
  loadCachedModelsForAdapter,
  type ModelAdapter,
} from './listModels';
import { IDEAS_OPEN, REPO_ROOT } from '../fs/paths';
import { getAgent, resolveAgent } from './run';
import { loadUserPreferences } from '../userPrefs';
import { promptOverride } from '../config';

/**
 * Load available model ids for the right adapter. Prefer the cache (even
 * stale) so the menu is instant; if the cache is empty, fall back to a
 * live CLI fetch via `getModels`, which writes the result back to disk.
 */
async function resolveRefineModels(adapter: ModelAdapter): Promise<string[]> {
  const cached = loadCachedModelsForAdapter(adapter, { allowStale: true });
  if (cached && cached.length > 0) return cached;
  try {
    const live = await getModels({ adapter });
    return live;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(
      `[elevate] WARN: could not fetch ${adapter} model list (${msg}). ` +
        `Run \`npm run auto:models -- --agent ${adapter}\` to populate the cache.\n`,
    );
    return [];
  }
}

const REFINED_BODY_FILE = '.refined-body.md';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Read a single line from stdin. */
function promptLine(question: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

/** Present a numbered menu and return the chosen item (or null for "skip"). */
async function promptMenu(
  title: string,
  items: string[],
  skipLabel: string,
): Promise<string | null> {
  process.stdout.write(`\n${title}\n`);
  items.forEach((item, i) => process.stdout.write(`  ${i + 1}. ${item}\n`));
  process.stdout.write(`  0. ${skipLabel}\n`);
  while (true) {
    const answer = await promptLine('Your choice: ');
    if (answer === '0') return null;
    const idx = parseInt(answer, 10) - 1;
    if (idx >= 0 && idx < items.length) return items[idx]!;
    process.stdout.write('  Invalid choice, try again.\n');
  }
}

/** List spark files in ideas/open/. */
function listSparks(): string[] {
  if (!fs.existsSync(IDEAS_OPEN)) return [];
  const files = fs.readdirSync(IDEAS_OPEN).filter((name) => name.endsWith('.md'));
  return files
    .map((name) => ({ name, data: parseIdeaSafe(path.join(IDEAS_OPEN, name)) }))
    .filter((f) => f.data && f.data.frontmatter.type !== 'plan')
    .map((f) => f.name)
    .sort();
}

function parseIdeaSafe(filePath: string) {
  try {
    return parseIdea(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Elevation
// ---------------------------------------------------------------------------

export async function elevateSparkToPlan(
  sparkPath: string,
  options?: {
    refineModel?: string | null;
    executeModel?: string | null;
    /** Explicit `--agent` CLI override; highest-precedence in the resolver chain. */
    cliAgent?: PipelineAgentId;
    /** Trusted caller-owned resolver; defaults to the stage-aware agent route. */
    adapterFor?: (id: PipelineAgentId) => AgentAdapter;
  },
): Promise<void> {
  if (!fs.existsSync(sparkPath)) {
    throw new Error(`[elevate] File not found: ${sparkPath}`);
  }

  const source = fs.readFileSync(sparkPath, 'utf8');
  const idea = parseIdea(source);
  const fileName = path.basename(sparkPath);

  if (idea.frontmatter.type === 'plan') {
    process.stdout.write(`[elevate] "${fileName}" is already a plan. Nothing to do.\n`);
    return;
  }

  process.stdout.write(`\n[elevate] Elevating spark: ${fileName}\n`);
  process.stdout.write(`  Title: ${idea.frontmatter.title}\n`);

  // --- Step 1: resolve which code agent runs the refine step ---
  // We use the same resolution chain as `auto:run-once` / `auto:pick` so
  // the user's agent choice is respected end-to-end:
  //   CLI flag `--agent` > idea frontmatter `agent:` > user prefs
  //   `defaultAgent` > 'codex'.
  // We do NOT consult user prefs for the menu listing itself — the model
  // menu reflects the resolved agent's adapter so the user only sees
  // models the agent can actually run.
  let prefs: ReturnType<typeof loadUserPreferences> = {};
  try {
    prefs = loadUserPreferences();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[elevate] WARN: could not read user prefs: ${msg}\n`);
  }
  const fmAgent = idea.frontmatter.agent;
  const fmModel = idea.frontmatter.model;

  const effectiveAgent = resolveAgent({
    cliAgent: options?.cliAgent,
    frontmatterAgent: fmAgent,
    prefsAgent: prefs.defaultAgent,
  });
  process.stdout.write(
    `  Refine agent (CLI=${options?.cliAgent ?? 'unset'} → ` +
      `fm=${fmAgent ?? 'unset'} → prefs=${prefs.defaultAgent ?? 'unset'}) → ${effectiveAgent}\n`,
  );
  if (fmModel) process.stdout.write(`  Model (frontmatter): ${fmModel}\n`);

  const modelAdapter: ModelAdapter | null = effectiveAgent === 'copilot' || effectiveAgent === 'opencode'
    ? effectiveAgent
    : null;
  const models = modelAdapter ? await resolveRefineModels(modelAdapter) : [];

  let refineModel = options?.refineModel;
  if (refineModel === undefined) {
    if (!modelAdapter) {
      // CLI agents without a model-list contract retain their configured default.
      refineModel = fmModel ?? prefs.defaultModel;
    } else if (models.length === 0) {
      // No model list available at all — fall through to a free-text prompt
      // so the user can still type an arbitrary model id instead of being
      // blocked by an empty menu.
      const typed = await promptLine(
        'No cached models available. Type the model id to use for refining (or press Enter to skip): ',
      );
      refineModel = typed || null;
    } else {
      // Surface the frontmatter model up-front (with a marker) so the user
      // sees the value that was already on the spark; if it's missing from
      // the live list we still offer it manually below.
      const items = [...models];
      if (fmModel && !items.includes(fmModel)) items.unshift(fmModel);
      const titleSuffix = fmModel
        ? `  [current: ${fmModel}]`
        : '';
      refineModel = await promptMenu(
        `Elevate spark to plan? Pick the ${effectiveAgent} model to investigate & write the plan${titleSuffix}:`,
        items,
        'Leave as spark (skip)',
      );
    }
  }
  if (refineModel === null) {
    process.stdout.write('  Kept as spark.\n');
    return;
  }

  // OpenCode requires an explicit --model at every invocation; refusing
  // here mirrors `run.ts`'s preflight and surfaces a clear failure
  // instead of letting the child spawn with no model.
  if (effectiveAgent === 'opencode' && !refineModel?.trim()) {
    process.stderr.write(
      '[elevate] opencode agent requires a model — pick one from the menu or pass --refine-model.\n',
    );
    return;
  }

  // --- Step 2: run refine agent ---
  process.stdout.write(
    `\n[elevate] Running ${effectiveAgent} (model: ${refineModel ?? 'auto'}) to expand spark into a plan...\n`,
  );

  const refinedBodyPath = path.join(REPO_ROOT, REFINED_BODY_FILE);
  if (fs.existsSync(refinedBodyPath)) fs.unlinkSync(refinedBodyPath);

  const ac = new AbortController();
  const onSigint = () => ac.abort();
  process.once('SIGINT', onSigint);

  const promptSections = [
    'You are a task-refinement assistant. Your only job is to expand the sparse',
    'idea body below into a detailed task description that a code agent can act on.',
    '',
    'Rules:',
    '- Write only the refined body as plain Markdown (no YAML frontmatter).',
    '- Preserve the ## Why section and expand it with concrete file paths,',
    '  implementation notes, and relevant context.',
    '- Replace any ## Acceptance section with a ## Verification section that has',
    '  two subsections:',
    '    ### Automated (must pass) — commands and e2e behaviours the pipeline',
    '      can verify by exit code. Always include `npm run test:changed`; the',
    '      pre-commit hook owns complete affected validation. For UI',
    '      ideas, list the concrete behaviours the Playwright spec at',
    '      `ideas/in-progress/<id>/e2e.spec.ts` must cover.',
    '    ### Manual (PR reviewer eyeballs) — anything that needs human judgement.',
    '- If the original body has no ## Acceptance section, still add ## Verification.',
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
  const repositoryPromptOverride = promptOverride('elevate');
  if (repositoryPromptOverride) {
    promptSections.push('', 'Repository prompt override:', repositoryPromptOverride);
  }
  const prompt = promptSections.join('\n');

  // Pick the adapter matching the resolved agent so the user choice
  // (frontmatter / prefs / CLI) is honoured end-to-end.
  const refineAgent: AgentAdapter = (options?.adapterFor ?? getAgent)(effectiveAgent);
  if (refineAgent.id !== effectiveAgent) throw new Error('Elevation resolver returned a different agent');

  // Start a periodic status ticker so the user knows it's still alive.
  const ticker = setInterval(() => {
    process.stdout.write(`  [${effectiveAgent}] still working…\n`);
  }, 5 * 60 * 1000); // every 5 min

  const result = await refineAgent.run({
    stage: 'elevate',
    prompt,
    repoRoot: REPO_ROOT,
    timeoutMs: 0, // no hard kill; user controls via SIGINT or closing the terminal
    attempt: 1,
    log: (line) => process.stdout.write(`  ${line}\n`),
    signal: ac.signal,
    model: refineModel ?? undefined,
  });

  clearInterval(ticker);

  process.removeListener('SIGINT', onSigint);

  if (!result.ok || !fs.existsSync(refinedBodyPath)) {
    process.stderr.write(
      '[elevate] Refine agent did not produce a plan. Kept as spark.\n',
    );
    if (fs.existsSync(refinedBodyPath)) fs.unlinkSync(refinedBodyPath);
    return;
  }

  const refinedBody = fs.readFileSync(refinedBodyPath, 'utf8');
  fs.unlinkSync(refinedBodyPath);

  // --- Step 3: pick execute model ---
  let executeModel = options?.executeModel;
  if (executeModel === undefined) {
    executeModel = !modelAdapter
      ? fmModel ?? prefs.defaultModel ?? null
      : await promptMenu(
          'Plan ready! Which model should execute it?',
          models,
          'Decide later (no model recorded)',
        );
  }

  // --- Step 4: update the idea file ---
  const updated = {
    frontmatter: {
      ...idea.frontmatter,
      type: 'plan' as const,
      max_attempts: idea.frontmatter.max_attempts ?? 4,
      allow_pr: idea.frontmatter.allow_pr ?? true,
      ...(executeModel ? { model: executeModel } : {}),
    },
    body: refinedBody.startsWith('\n') ? refinedBody : `\n${refinedBody}`,
  };

  fs.writeFileSync(sparkPath, serializeIdea(updated), 'utf8');
  process.stdout.write(
    `\n✓ Elevated to plan (model: ${executeModel ?? 'unset'}).\n` +
      `  File: ${fileName}\n` +
      `  Run \`npm run auto:run-once\` to kick the pipeline.\n`,
  );
}

// ---------------------------------------------------------------------------
// Entry
// ---------------------------------------------------------------------------

export async function runElevateCli(args = process.argv.slice(2)): Promise<void> {
  const isAuto = args.includes('--auto');

  // Parse flags
  let refineModel: string | undefined;
  let executeModel: string | undefined;
  let cliAgent: PipelineAgentId | undefined;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--refine-model' && i + 1 < args.length) {
      refineModel = args[++i];
    } else if (args[i] === '--execute-model' && i + 1 < args.length) {
      executeModel = args[++i];
    } else if (args[i] === '--agent' && i + 1 < args.length) {
      const next = args[++i];
      if (!isPipelineAgentId(next)) {
        process.stderr.write(
          `[elevate] --agent must be a registered agent identifier, got ${JSON.stringify(next)}\n`,
        );
        process.exit(2);
      }
      cliAgent = next;
    }
  }

  const targetPath = args.filter((a) => !a.startsWith('--'))[0];

  let resolvedPath: string | null = null;

  if (targetPath) {
    // User provided a path — resolve relative to repo root if needed
    resolvedPath = path.isAbsolute(targetPath)
      ? targetPath
      : path.join(REPO_ROOT, targetPath);
  } else {
    // No path given — list spark files for selection
    const sparks = listSparks();

    if (sparks.length === 0) {
      process.stdout.write(
        '[elevate] No spark files found in ideas/open/.\n' +
          '  Create one first with `npm run ideas:new -- "your idea"`\n',
      );
      process.exit(0);
    }

    if (isAuto) {
      // Auto-pick the first spark
      resolvedPath = path.join(IDEAS_OPEN, sparks[0]!);
      process.stdout.write(
        `[elevate] Auto-selected: ${sparks[0]}\n`,
      );
    } else {
      // Let user pick
      const chosen = await promptMenu(
        'Pick a spark to elevate:',
        sparks.map((f) => f.replace(/\.md$/, '')),
        'Cancel',
      );
      if (!chosen) {
        process.stdout.write('[elevate] Cancelled.\n');
        process.exit(0);
      }
      resolvedPath = path.join(IDEAS_OPEN, `${chosen}.md`);
    }
  }

  if (!resolvedPath) {
    process.stderr.write('[elevate] No file resolved.\n');
    process.exit(1);
  }

  await elevateSparkToPlan(resolvedPath, {
    refineModel,
    executeModel,
    cliAgent,
  });
}

if (typeof module !== 'undefined' && typeof require !== 'undefined' && require.main === module) {
  runElevateCli().catch((err) => {
    process.stderr.write(
      `[elevate] fatal: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`,
    );
    process.exit(1);
  });
}
