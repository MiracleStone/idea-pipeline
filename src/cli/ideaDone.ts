/**
 * Finalize an explicitly approved idea inside its isolated worktree.
 * The source checkout's branch, index and files are never updated.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import * as ts from 'typescript';
import { FileWorkflowStore } from '@nomi-ai/workflow/node';

import { assertSafeOrigin, runGit } from '../git/commit';
import { REPO_ROOT } from '../fs/paths';
import { parseIdea, serializeIdea } from '../schema/ideaSchema';

function die(message: string): never { throw new Error(`ideas:done: ${message}`); }
function step(message: string): void { console.log(`  ${message}`); }

export interface GhPr {
  number: number;
  state: 'OPEN' | 'MERGED' | 'CLOSED';
  baseRefName: string;
  title: string;
  body: string | null;
  headRefOid?: string;
  headRefName?: string;
  url?: string;
  files?: { path: string }[];
}

export interface DoneCommandResult { status: number | null; stdout: string; stderr: string }
export interface DoneDependencies {
  repoRoot: string;
  baseBranch: string;
  git: typeof runGit;
  gh(args: string[], cwd: string): DoneCommandResult;
  validate(cwd: string, baseRef: string): Promise<void>;
  assertUnused(cwd: string): void;
}

export interface DoneResult {
  code: number;
  status: 'merged' | 'merged-cleanup-pending';
  message: string;
  pr: number;
  head?: string;
  worktreePath?: string;
}

export type FinalValidationCommand = (command: string, args: string[], cwd: string, capture: boolean) => DoneCommandResult;
const validationCommand: FinalValidationCommand = (command, args, cwd, capture) => {
  const result = spawnSync(command, args, {
    cwd, encoding: 'utf8', stdio: capture ? 'pipe' : 'inherit', shell: process.platform === 'win32' && command.endsWith('.cmd'),
    windowsHide: true, timeout: 30 * 60_000, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, CI: '1' },
  });
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? result.error?.message ?? '' };
};

/** Consumer validation hook; absent hooks require the project's own validate script. */
export async function validateFinalHead(cwd: string, baseRef: string, command: FinalValidationCommand = validationCommand): Promise<void> {
  const raw = process.env.NOMI_IDEA_PIPELINE_FINAL_VALIDATION;
  const hook: unknown = raw ? JSON.parse(raw) : { command: process.platform === 'win32' ? 'npm.cmd' : 'npm', args: ['run', 'validate'] };
  if (!hook || typeof hook !== 'object' || Array.isArray(hook)) die('final validation hook must be an object');
  const value = hook as { command?: unknown; args?: unknown };
  if (typeof value.command !== 'string' || !value.command.trim() || !Array.isArray(value.args) || value.args.some(arg => typeof arg !== 'string')) die('final validation hook requires command and string args');
  const args = (value.args as string[]).map(arg => arg.replaceAll('{baseRef}', baseRef));
  const result = command(value.command as string, args, cwd, false);
  if (result.status !== 0) die(`final validation failed (exit ${result.status}; ${result.stderr})`);
}
/** Fail closed when this host cannot prove that deleting the checkout is safe. */
export function assertWorktreeUnused(cwd: string): void {
  if (process.platform === 'win32') die('Windows cannot reliably establish other processes\' working directories; stop owned services, inspect the checkout, then use explicit ideas:cleanup');
  const result = spawnSync('lsof', ['-t', '+D', cwd], { encoding: 'utf8', timeout: 30_000 });
  if (result.status !== 1 || result.stdout.trim() || result.stderr.trim()) {
    die(`cannot confirm the checkout is unused; stop its owned services before cleanup (${result.error?.message || result.stdout.trim() || result.stderr.trim() || `lsof exit ${result.status}`})`);
  }
}

const defaults: DoneDependencies = {
  repoRoot: REPO_ROOT,
  baseBranch: process.env.NOMI_IDEA_PIPELINE_BASE_BRANCH ?? 'master',
  git: runGit,
  gh: (args, cwd) => {
    const result = spawnSync('gh', args, { cwd, encoding: 'utf8', timeout: 60_000, windowsHide: true });
    return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? result.error?.message ?? '' };
  },
  validate: validateFinalHead,
  assertUnused: assertWorktreeUnused,
};

export function sanitizeSquashCommitBody(body: string): string {
  let removedCoAuthor = false;
  const lines = body.split(/\r?\n/).filter((line) => {
    const isCoAuthor = /^\s*Co-authored-by\s*:/i.test(line);
    removedCoAuthor ||= isCoAuthor;
    return !isCoAuthor;
  });

  while (lines.length > 0 && lines.at(-1)!.trim().length === 0) lines.pop();
  if (removedCoAuthor && /^\s*[-_*]{3,}\s*$/.test(lines.at(-1) ?? '')) lines.pop();
  return lines.join('\n').trim();
}

export function squashMergeArgs(pr: GhPr, expectedHeadCommit: string): string[] {
  const body = sanitizeSquashCommitBody(pr.body ?? '')
    || `- Finalize PR #${pr.number} after validation`;
  return [
    'pr',
    'merge',
    String(pr.number),
    '--squash',
    '--match-head-commit',
    expectedHeadCommit,
    '--subject',
    pr.title,
    '--body',
    body,
  ];
}

function nextSpecPrefix(specsDir: string): string {
  fs.mkdirSync(specsDir, { recursive: true });
  const max = fs.readdirSync(specsDir).reduce((m, f) => {
    const n = /^(\d+)-/.exec(f);
    return n ? Math.max(m, parseInt(n[1]!, 10)) : m;
  }, 0);
  return String(max + 1).padStart(2, '0');
}

/**
 * Rewrite the import path from the depth used in ideas/in-progress/<id>/ or
 * ideas/done/<id>/ (3 levels deep) to tests/e2e/specs/ (1 level deep).
 */
function rewriteImports(source: string): string {
  return source.replace(
    /from\s+(['"])\.\.\/\.\.\/\.\.\/tests\/e2e\/fixtures\//g,
    "from $1../fixtures/",
  );
}

/**
 * Decide what (if anything) to promote from an idea's e2e spec.
 *
 * Promotion is opt-in. There are two ways to opt in:
 *
 * 1. **Per-test** (preferred for partial promotion):
 *    Prefix individual `test(...)` calls with `// @promote`. Only those tests
 *    (and the surrounding `describe` / `beforeEach` / `afterEach` scaffolding
 *    they need) end up in `tests/e2e/specs/`. The full spec stays archived
 *    in `ideas/done/<id>/e2e.spec.ts`.
 *
 *    ```ts
 *    test.describe('foo', () => {
 *      // @promote
 *      test('core regression', ...);   // ← promoted
 *      test('surface check', ...);     // ← archive only
 *    });
 *    ```
 *
 *    A `describe` block with zero `@promote` children is dropped entirely.
 *    A `describe` block with ≥1 `@promote` child keeps that block's own
 *    `beforeEach` / `afterEach` / `beforeAll` / `afterAll` hooks and any
 *    intermediate variable declarations, but drops the non-promoted tests.
 *
 * 2. **Whole-file** (legacy, coarse):
 *    The leading `/** ... *\/` doc block contains
 *      * Promote: yes | true | regression
 *    AND no per-test `@promote` markers exist anywhere in the file. The
 *    entire spec is promoted verbatim.
 *
 *    If both forms appear, **per-test wins** — the file header is ignored
 *    and only annotated tests promote.
 *
 * Returns:
 *   - `null` → nothing promotes; archive only.
 *   - a string → the source text to write into `tests/e2e/specs/`.
 */
function extractPromotedSpec(source: string): string | null {
  // ── 1. Check for whole-file marker in the leading doc block. ──────────────
  const headerMatch = /^\s*\/\*\*([\s\S]*?)\*\//.exec(source);
  const promoteLine = headerMatch ? /\*\s*Promote\s*:\s*([^\r\n]+)/i.exec(headerMatch[1]!) : null;
  const wholeFileOptIn = (() => {
    if (!promoteLine) return false;
    const value = promoteLine[1]!.trim().toLowerCase();
    return new Set(['yes', 'true', 'regression', 'on', 'promote']).has(value);
  })();

  // ── 2. Parse and walk the AST to find @promote markers on test() calls. ──
  const sf = ts.createSourceFile('e2e.spec.ts', source, ts.ScriptTarget.Latest, true);

  function isTestCall(node: ts.Node): boolean {
    if (!ts.isCallExpression(node)) return false;
    const expr = node.expression;
    if (ts.isIdentifier(expr)) return expr.text === 'test';
    if (
      ts.isPropertyAccessExpression(expr) &&
      ts.isIdentifier(expr.expression) &&
      expr.expression.text === 'test' &&
      ts.isIdentifier(expr.name)
    ) {
      // test.skip / test.only / test.fixme — still "a test"
      return ['skip', 'only', 'fixme'].includes(expr.name.text);
    }
    return false;
  }

  function isDescribeCall(node: ts.Node): boolean {
    if (!ts.isCallExpression(node)) return false;
    const expr = node.expression;
    return (
      ts.isPropertyAccessExpression(expr) &&
      ts.isIdentifier(expr.expression) &&
      expr.expression.text === 'test' &&
      ts.isIdentifier(expr.name) &&
      ['describe', 'describe.skip', 'describe.only'].some((s) =>
        s === 'describe' ? expr.name.text === 'describe' : false,
      )
    );
  }

  function hasPromoteMarker(node: ts.Node): boolean {
    const ranges = ts.getLeadingCommentRanges(source, node.getFullStart());
    if (!ranges) return false;
    return ranges.some((r) => /@promote\b/i.test(source.slice(r.pos, r.end)));
  }

  /**
   * Collect text ranges to delete. Walk the statement list. For each:
   *  - `test(...)` ExpressionStatement: drop unless @promote.
   *  - `test.describe(...)` ExpressionStatement: recurse into body block.
   *      * If 0 promoted tests are anywhere inside → drop the whole describe.
   *      * Otherwise keep the describe; drop only the non-promoted children.
   */
  const dropRanges: [number, number][] = [];
  let hasAnyPromoteMarker = false;

  function countPromotedTestsDeep(block: ts.Block): number {
    let n = 0;
    for (const stmt of block.statements) {
      if (
        ts.isExpressionStatement(stmt) &&
        ts.isCallExpression(stmt.expression) &&
        isTestCall(stmt.expression) &&
        hasPromoteMarker(stmt)
      ) {
        n++;
      } else if (
        ts.isExpressionStatement(stmt) &&
        ts.isCallExpression(stmt.expression) &&
        isDescribeCall(stmt.expression)
      ) {
        const innerBlock = getDescribeBlock(stmt.expression);
        if (innerBlock) n += countPromotedTestsDeep(innerBlock);
      }
    }
    return n;
  }

  function getDescribeBlock(call: ts.CallExpression): ts.Block | null {
    const fn = call.arguments[1] ?? call.arguments[0];
    if (!fn) return null;
    if (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) {
      return ts.isBlock(fn.body) ? fn.body : null;
    }
    return null;
  }

  function visit(statements: readonly ts.Statement[]) {
    for (const stmt of statements) {
      if (!ts.isExpressionStatement(stmt) || !ts.isCallExpression(stmt.expression)) continue;
      if (isTestCall(stmt.expression)) {
        const promoted = hasPromoteMarker(stmt);
        if (promoted) hasAnyPromoteMarker = true;
        else dropRanges.push([stmt.getFullStart(), stmt.getEnd()]);
      } else if (isDescribeCall(stmt.expression)) {
        const block = getDescribeBlock(stmt.expression);
        if (!block) continue;
        const promotedInside = countPromotedTestsDeep(block);
        if (promotedInside === 0) {
          dropRanges.push([stmt.getFullStart(), stmt.getEnd()]);
        } else {
          hasAnyPromoteMarker = true;
          visit(block.statements);
        }
      }
    }
  }

  visit(sf.statements);

  // ── 3. Decide what to emit. ──────────────────────────────────────────────
  if (!hasAnyPromoteMarker) {
    // No per-test markers anywhere. Fall back to the whole-file flag.
    return wholeFileOptIn ? source : null;
  }

  // Apply the drops back-to-front so earlier indices stay valid.
  dropRanges.sort((a, b) => b[0] - a[0]);
  let out = source;
  for (const [start, end] of dropRanges) {
    out = out.slice(0, start) + out.slice(end);
  }

  // Trim runs of 3+ consecutive blank lines created by the deletions.
  out = out.replace(/\n{3,}/g, '\n\n');

  return out;
}

interface PromoteResult {
  promotedSpecRel: string | null;
  promoteSkipped: boolean;
}

/**
 * Perform the actual move + spec promotion inside `cwd`. The caller is
 * responsible for ensuring `cwd` has the correct branch checked out and a
 * clean working tree.
 */
function performPromotion(cwd: string, ideaId: string, prUrl?: string): PromoteResult {
  const inProgressDir = path.join(cwd, 'ideas', 'in-progress', ideaId);
  const inProgressLog = path.join(cwd, 'ideas', 'in-progress', `${ideaId}.log`);
  const doneDir = path.join(cwd, 'ideas', 'done', ideaId);

  if (!fs.existsSync(inProgressDir)) {
    die(`ideas/in-progress/${ideaId}/ not found in ${cwd}`);
  }
  if (fs.existsSync(doneDir)) {
    die(`ideas/done/${ideaId}/ already exists in ${cwd}`);
  }

  fs.mkdirSync(doneDir, { recursive: true });
  for (const file of fs.readdirSync(inProgressDir)) {
    fs.renameSync(path.join(inProgressDir, file), path.join(doneDir, file));
  }
  if (fs.existsSync(inProgressLog)) {
    fs.renameSync(inProgressLog, path.join(doneDir, `${ideaId}.log`));
  }
  fs.rmdirSync(inProgressDir);
  for (const file of fs.readdirSync(doneDir).filter((name) => name.endsWith('.md'))) {
    const target = path.join(doneDir, file);
    let idea;
    try { idea = parseIdea(fs.readFileSync(target, 'utf8')); } catch { continue; }
    if (idea.frontmatter.id === ideaId && idea.frontmatter.result) {
      idea.frontmatter.result.status = 'done';
      if (prUrl) idea.frontmatter.result.pr = prUrl;
      fs.writeFileSync(target, serializeIdea(idea));
    }
  }
  step(`moved ideas/in-progress/${ideaId}/ → ideas/done/${ideaId}/`);

  const e2eSpec = path.join(doneDir, 'e2e.spec.ts');
  let promotedSpecRel: string | null = null;
  let promoteSkipped = false;
  if (fs.existsSync(e2eSpec)) {
    const original = fs.readFileSync(e2eSpec, 'utf8');
    const promotedSource = extractPromotedSpec(original);
    if (promotedSource === null) {
      promoteSkipped = true;
      step(`e2e spec has no @promote markers or \`Promote: yes\` — archived only`);
    } else {
      const specsDir = path.join(cwd, 'tests', 'e2e', 'specs');
      const prefix = nextSpecPrefix(specsDir);
      const slug = ideaId.replace(/^\d{4}-\d{2}-\d{2}-/, '').slice(0, 40);
      const promotedName = `${prefix}-${slug}.spec.ts`;
      const promotedPath = path.join(specsDir, promotedName);

      fs.writeFileSync(promotedPath, rewriteImports(promotedSource), 'utf8');
      promotedSpecRel = `tests/e2e/specs/${promotedName}`;
      const subset = promotedSource !== original;
      step(`promoted e2e spec → ${promotedSpecRel}${subset ? ' (per-test subset)' : ' (whole file)'}`);
    }
  }

  return { promotedSpecRel, promoteSkipped };
}

function buildCommitMessage(ideaId: string, promotedSpecRel: string | null, promoteSkipped: boolean): string {
  const bullets = [`- Move ideas/in-progress/${ideaId}/ → ideas/done/${ideaId}/`];
  if (promotedSpecRel) bullets.push(`- Promote e2e spec → ${promotedSpecRel}`);
  else if (promoteSkipped) bullets.push(`- e2e spec archived only (no @promote markers or Promote: yes header)`);
  return `chore: promote idea ${ideaId} to done\n\n${bullets.join('\n')}`;
}

interface WorktreeRecord { directory: string; branch?: string; locked: boolean }
function registeredWorktrees(git: typeof runGit, cwd: string): WorktreeRecord[] {
  return git(['worktree', 'list', '--porcelain'], { cwd }).stdout.split(/\r?\n\r?\n/).flatMap((record) => {
    const lines = record.split(/\r?\n/);
    const directory = lines.find((line) => line.startsWith('worktree '))?.slice(9);
    return directory ? [{ directory: path.resolve(directory),
      branch: lines.find((line) => line.startsWith('branch refs/heads/'))?.slice(18),
      locked: lines.some((line) => line === 'locked' || line.startsWith('locked ')) }] : [];
  });
}

function parseDoneId(argv: string[]): string {
  let id: string | undefined;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    if (arg === '--id') id = argv[++index];
    else if (arg === '--no-merge' || arg === '--no-push') die(`${arg} no longer falls back to modifying the source checkout; finalize an isolated PR worktree, or use ideas:cleanup for cleanup only`);
    else if (arg.startsWith('--') || id) die(`unknown or duplicate argument: ${arg}`);
    else id = arg;
  }
  if (!id || !/^[a-z0-9][a-z0-9-]{0,120}$/.test(id)) die('requires a safe idea id');
  return id;
}

export async function runDoneCli(argv = process.argv.slice(2), dependencies: Partial<DoneDependencies> = {}): Promise<DoneResult> {
  const deps = { ...defaults, ...dependencies };
  const id = parseDoneId(argv);
  const common = deps.git(['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: deps.repoRoot }).stdout;
  const release = await new FileWorkflowStore(path.join(common, 'nomi-pipeline', 'finalize-locks')).acquireRun(id);
  try { return await finalizeIdea(id, deps); } finally { release(); }
}

async function finalizeIdea(id: string, deps: DoneDependencies): Promise<DoneResult> {
  const branch = `auto/idea-${id}`;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/.test(deps.baseBranch)) die('invalid target branch');
  const baseRef = `origin/${deps.baseBranch}`;
  assertSafeOrigin(deps.repoRoot, deps.git);
  const common = deps.git(['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: deps.repoRoot }).stdout;
  const cleanupReceipt = path.join(common, 'nomi-pipeline', `cleanup-${id}.json`);
  const gh = (args: string[], cwd = deps.repoRoot): string => {
    const result = deps.gh(args, cwd);
    if (result.status !== 0) die(`GitHub command failed: ${result.stderr || result.stdout}`);
    return result.stdout.trim();
  };
  const query = ['pr', 'list', '--head', branch, '--state', 'all', '--json',
    'number,state,baseRefName,title,body,headRefOid,headRefName,url', '--limit', '2'];
  const matches = JSON.parse(gh(query)) as GhPr[];
  if (!Array.isArray(matches) || matches.length !== 1) die(`expected exactly one PR for ${branch}; no source-workspace fallback is allowed`);
  let pr = matches[0]!;
  if (pr.baseRefName !== deps.baseBranch || (pr.headRefName && pr.headRefName !== branch)) die('PR target or source branch does not match the requested idea');
  if (pr.state === 'CLOSED') die(`PR #${pr.number} is closed without merge`);
  const record = registeredWorktrees(deps.git, deps.repoRoot).find((entry) => entry.branch === branch);
  if (!record) {
    if (pr.state === 'MERGED') {
      const details = JSON.parse(gh(['pr', 'view', String(pr.number), '--json', 'files'])) as GhPr;
      if (details.files?.some((file) => file.path.startsWith(`ideas/done/${id}/`))) {
        try {
          if (!pr.headRefOid) die('merged PR has no head for cleanup reconciliation');
          if (fs.existsSync(cleanupReceipt)) {
            const saved = JSON.parse(fs.readFileSync(cleanupReceipt, 'utf8'));
            if (saved.ideaId !== id || saved.pr !== pr.number || saved.head !== pr.headRefOid || typeof saved.worktreePath !== 'string') die('cleanup receipt does not match merged PR');
            if (fs.existsSync(saved.worktreePath)) die(`unregistered residual directory remains at ${saved.worktreePath}; inspect it and use explicit residual cleanup`);
          }
          const ref = `refs/heads/${branch}`;
          const local = deps.git(['rev-parse', '--verify', '--quiet', ref], { cwd: deps.repoRoot, allowFail: true });
          if (local.ok && local.stdout !== pr.headRefOid) die('local feature branch changed after merge; retaining it');
          if (!local.ok && local.exitCode !== 1) die('cannot inspect local feature branch');
          const remote = deps.git(['ls-remote', '--heads', 'origin', ref], { cwd: deps.repoRoot }).stdout;
          if (remote && remote !== `${pr.headRefOid}\t${ref}`) die('remote feature branch changed after merge; retaining it');
          if (local.ok) deps.git(['update-ref', '-d', ref, pr.headRefOid], { cwd: deps.repoRoot });
          if (remote) deps.git(['push', `--force-with-lease=${ref}:${pr.headRefOid}`, 'origin', `:${ref}`], { cwd: deps.repoRoot });
          return { code: 0, status: 'merged', pr: pr.number, head: pr.headRefOid, message: 'PR already merged with promotion; checkout and feature branches are removed' };
        } catch (error) {
          return { code: 5, status: 'merged-cleanup-pending', pr: pr.number, head: pr.headRefOid,
            message: `PR merged; cleanup reconciliation remains pending: ${error instanceof Error ? error.message : String(error)}` };
        }
      }
    }
    die(`isolated worktree for ${branch} is missing; restore it before finalization`);
  }
  const cwd = record.directory;
  if (record.locked || path.resolve(cwd) === path.resolve(deps.repoRoot)) die('finalization requires an unlocked isolated worktree');
  const stat = fs.lstatSync(cwd);
  if (!stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync(cwd) !== cwd) die('worktree must be a real directory');
  const git = (args: string[], allowFail = false) => deps.git(args, { cwd, allowFail });
  const metadataDir = path.join(git(['rev-parse', '--absolute-git-dir']).stdout, 'nomi-pipeline');
  const resumeFile = path.join(metadataDir, 'finalize.json');
  const clean = () => {
    if (git(['status', '--porcelain', '--untracked-files=all']).stdout) die(`worktree has tracked or untracked changes; preserve and commit them before finalization: ${cwd}`);
  };
  clean();
  if (git(['branch', '--show-current']).stdout !== branch) die('worktree branch changed');
  const doneDir = path.join(cwd, 'ideas', 'done', id);
  const inProgressDir = path.join(cwd, 'ideas', 'in-progress', id);
  let head = git(['rev-parse', 'HEAD']).stdout;
  const checkHead = () => {
    clean();
    if (git(['rev-parse', 'HEAD']).stdout !== head) die('worktree HEAD changed during finalization');
  };
  const remoteHead = (ref: string): string => {
    const result = git(['ls-remote', '--heads', 'origin', ref]);
    const lines = result.stdout.split(/\r?\n/).filter(Boolean);
    if (lines.length > 1) die(`ambiguous remote ref ${ref}`);
    return lines[0]?.split(/\s+/)[0] ?? '';
  };
  if (pr.state === 'OPEN') {
    const expectedRemote = remoteHead(`refs/heads/${branch}`);
    if (!expectedRemote || expectedRemote !== pr.headRefOid) die('PR and remote branch heads differ; refresh before finalization');
    if (!git(['merge-base', '--is-ancestor', expectedRemote, 'HEAD'], true).ok) {
      let saved;
      try { saved = JSON.parse(fs.readFileSync(resumeFile, 'utf8')); } catch { /* Fail closed without a matching receipt. */ }
      if (saved?.formatVersion !== 1 || saved.ideaId !== id || saved.pr !== pr.number || saved.expectedRemote !== expectedRemote || saved.head !== head) {
        die('local branch does not contain the current remote PR head and no matching finalization receipt exists');
      }
    }
    if (!fs.existsSync(doneDir)) {
      if (!fs.existsSync(inProgressDir)) die('in-progress idea is missing from the isolated worktree');
      const promoted = performPromotion(cwd, id, pr.url);
      const paths = [`ideas/in-progress/${id}`, `ideas/done/${id}`, ...(promoted.promotedSpecRel ? [promoted.promotedSpecRel] : [])];
      git(['add', '--', ...paths]);
      git(['commit', '-m', buildCommitMessage(id, promoted.promotedSpecRel, promoted.promoteSkipped)]);
    } else if (fs.existsSync(inProgressDir)) die('both in-progress and done directories exist; inspect the interrupted promotion');
    clean();
    git(['fetch', 'origin', `+refs/heads/${deps.baseBranch}:refs/remotes/${baseRef}`]);
    const baseHead = git(['rev-parse', baseRef]).stdout;
    git(['rebase', baseRef]);
    clean();
    head = git(['rev-parse', 'HEAD']).stdout;
    fs.mkdirSync(metadataDir, { recursive: true });
    const temporary = `${resumeFile}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify({ formatVersion: 1, ideaId: id, pr: pr.number, expectedRemote, head, baseHead }));
    fs.renameSync(temporary, resumeFile);
    await deps.validate(cwd, baseRef);
    checkHead();
    if (git(['rev-parse', baseRef]).stdout !== baseHead || remoteHead(`refs/heads/${deps.baseBranch}`) !== baseHead) {
      die('target branch advanced during validation; re-run finalization to rebase and validate again');
    }
    assertSafeOrigin(cwd, deps.git);
    git(['push', `--force-with-lease=refs/heads/${branch}:${expectedRemote}`, 'origin', `HEAD:refs/heads/${branch}`]);
    checkHead();
    pr = JSON.parse(gh(['pr', 'view', String(pr.number), '--json', 'number,state,baseRefName,title,body,headRefOid,headRefName,url'], cwd)) as GhPr;
    if (pr.state !== 'OPEN' || pr.baseRefName !== deps.baseBranch || pr.headRefName !== branch || pr.headRefOid !== head) die('PR changed after validation; refusing merge');
    if (remoteHead(`refs/heads/${deps.baseBranch}`) !== baseHead) die('target branch advanced before merge; re-run finalization');
    const mergeArgs = squashMergeArgs(pr, head);
    const bodyIndex = mergeArgs.indexOf('--body');
    const bodyFile = path.join(metadataDir, `squash-body-${head}.md`);
    fs.writeFileSync(bodyFile, mergeArgs[bodyIndex + 1]!);
    mergeArgs.splice(bodyIndex, 2, '--body-file', bodyFile);
    gh(mergeArgs, cwd);
    const merged = JSON.parse(gh(['pr', 'view', String(pr.number), '--json', 'state,headRefOid'], cwd)) as GhPr;
    if (merged.state !== 'MERGED' || merged.headRefOid !== head) die('merge result could not be confirmed; workspace retained for reconciliation');
  } else {
    if (pr.state !== 'MERGED' || head !== pr.headRefOid) die('merged PR does not match the retained worktree head');
    git(['fetch', 'origin', `+refs/heads/${deps.baseBranch}:refs/remotes/${baseRef}`]);
    if (!git(['cat-file', '-e', `${baseRef}:ideas/done/${id}`], true).ok) die('merged PR did not include idea promotion; create a separate isolated follow-up');
  }

  // Merge is already complete. Cleanup failure must never be reported as a
  // failed implementation or retried by repeating promotion and merge.
  try {
    checkHead();
    const ignored = git(['ls-files', '--others', '--ignored', '--exclude-standard', '--directory']).stdout
      .split(/\r?\n/).filter(Boolean).filter((file) => !/(^|\/)(node_modules|dist)\/$/.test(file) && !file.startsWith('generated/'));
    if (ignored.length) die(`preserve ignored artifacts before cleanup: ${ignored.slice(0, 10).join(', ')}`);
    const current = registeredWorktrees(deps.git, deps.repoRoot).find((entry) => entry.directory === cwd);
    if (!current || current.locked || current.branch !== branch) die('worktree ownership changed before cleanup');
    const remote = remoteHead(`refs/heads/${branch}`);
    if (remote && remote !== head) die('remote feature branch advanced after merge; retaining its workspace');
    deps.assertUnused(cwd);
    fs.mkdirSync(path.dirname(cleanupReceipt), { recursive: true });
    const cleanupTemporary = `${cleanupReceipt}.${process.pid}.tmp`;
    fs.writeFileSync(cleanupTemporary, JSON.stringify({ ideaId: id, pr: pr.number, head, worktreePath: cwd }));
    fs.renameSync(cleanupTemporary, cleanupReceipt);
    deps.git(['worktree', 'remove', cwd], { cwd: deps.repoRoot });
    if (fs.existsSync(cwd)) die('worktree removal left files on disk; inspect before residual cleanup');
    if (registeredWorktrees(deps.git, deps.repoRoot).some((entry) => entry.directory === cwd)) die('worktree remains registered after cleanup');
    deps.git(['update-ref', '-d', `refs/heads/${branch}`, head], { cwd: deps.repoRoot });
    if (remote) deps.git(['push', `--force-with-lease=refs/heads/${branch}:${head}`, 'origin', `:refs/heads/${branch}`], { cwd: deps.repoRoot });
    return { code: 0, status: 'merged', pr: pr.number, head, message: `idea ${id} merged and isolated checkout removed` };
  } catch (error) {
    return { code: 5, status: 'merged-cleanup-pending', pr: pr.number, head, worktreePath: cwd,
      message: `PR merged; cleanup remains pending: ${error instanceof Error ? error.message : String(error)}` };
  }
}

if (typeof module !== 'undefined' && typeof require !== 'undefined' && require.main === module) {
  runDoneCli().then((result) => { console.log(result.message); process.exitCode = result.code; })
    .catch((error) => { console.error(String(error)); process.exitCode = 1; });
}
