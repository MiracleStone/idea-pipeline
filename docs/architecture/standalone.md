# Standalone integration

This repository owns @nomi-ai/idea-pipeline. It depends on @nomi-ai/workflow through its public exports. Consumer repositories can place both repositories in sibling Git submodules and declare them as npm workspaces. Build workflow first, then idea-pipeline.

The committed source-development lockfile requires a sibling ../workflow checkout. Run npm ci --ignore-scripts and npm run build in workflow first, then the same commands in idea-pipeline. Each repository owns its build configuration; consumers may also compose both source checkouts as npm workspaces. Registry installation will require publication and a registry-oriented lockfile update; do not commit machine-specific absolute dependencies.

Consumer configuration:
- NOMI_IDEA_PIPELINE_REPO_ROOT: consuming project root (the CLI --repo-root sets this).
- NOMI_IDEA_PIPELINE_VALIDATE_COMMAND: dispatch validation command, default npm run validate.
- NOMI_IDEA_PIPELINE_FINAL_VALIDATION: optional JSON object {"command":"node","args":["verify.cjs","{baseRef}"]}. Absent configuration runs npm run validate after rebase; failure blocks finalization.
- NOMI_IDEA_PIPELINE_BASE_PROMPT: optional absolute path to project-owned base instructions.
- NOMI_IDEA_PIPELINE_PROMPT_OVERRIDES: per-stage JSON prompt additions.

Nomi's coverage-planned finalization uses a project-owned validation command and its original project-owned base prompt. These compatibility hooks preserve Nomi's existing validation gates without requiring other projects to contain Nomi scripts.

@nomi/agent-link is an optional peer. Only paired command helper/proxy features require it. Standard workflows, local adapters, and stdio/SSH transports do not load it. Transport integration tests require a local peer installation; all tests use controlled fixtures and never invoke models.

The repositories remain private during development. No open-source license has been selected yet; public release and registry publication are pending that decision.


Reusable execution adapters are exported through @nomi-ai/idea-pipeline/runners; this subpath does not initialize idea state or require a project root. Paired helper/proxy support still loads its optional transport only when invoked.
The source-development lockfile resolves workflow from the sibling ../workflow checkout. npm ci --ignore-scripts was verified with the normal semver manifest and this relative lock. Build workflow first. CI pins the reviewed workflow commit, which must be pushed before the pipeline CI runs.

While workflow is private, add the `NOMI_AI_READ_TOKEN` Actions secret to the idea-pipeline repository using a credential with read-only contents access to workflow. The default `GITHUB_TOKEN` only accesses the repository running the job. Once workflow is public, checkout can fall back to that default token. Do not store tokens in source or local manifests. See [GitHub token permissions](https://docs.github.com/en/actions/concepts/security/github_token).
Library imports default to process.cwd() and do not write files. Explicit --repo-root remains supported. Optional worktree generation uses a consumer gen script when present, or NOMI_IDEA_PIPELINE_SETUP_SCRIPT; projects without generation scripts can run normally.

## Source hosting

Both repositories are currently private under the miracleStone GitHub account:

- [idea-pipeline](https://github.com/miracleStone/idea-pipeline)
- [workflow](https://github.com/miracleStone/workflow)

Repository hosting does not change the @nomi-ai npm package names or vendor/nomi-ai consumer paths. Git submodules use https://github.com/miracleStone/idea-pipeline.git and https://github.com/miracleStone/workflow.git. The pipeline CI checks out miracleStone/workflow at the reviewed pinned commit. Because it is another private repository, configure NOMI_AI_READ_TOKEN with read-only access to workflow before running CI; the default job token cannot read it. Credentials must be provided through GitHub Actions secrets, never committed or copied into these repositories.
