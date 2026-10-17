# @nomi-ai/idea-pipeline

Private source repository: [miracleStone/idea-pipeline](https://github.com/miracleStone/idea-pipeline). Its workflow dependency is hosted at [miracleStone/workflow](https://github.com/miracleStone/workflow). npm names remain `@nomi-ai/idea-pipeline` and `@nomi-ai/workflow`; consumer source paths remain `vendor/nomi-ai/idea-pipeline` and `vendor/nomi-ai/workflow`. See [integration and configuration](docs/architecture/standalone.md).

## Autonomous goal orchestration

Give the pipeline a goal and operator-owned agent profiles. It asks the planner
to inspect the repository, decompose the work, identify parallel tasks and write
a workflow plus its rationale. The validated workflow and compiled plan are
saved before execution. The same command then runs the dependency graph and its
final verification task:

```bash
idea-pipeline goal run --goal-file goal.txt --config goal-config.json --store-root F:/PipelineState/goals --run-id feature-001
```

Use `--plan-only` to save a reviewable plan without starting workers. Continue
that saved plan with `--resume` and the same goal, configuration, store and run ID:

```bash
idea-pipeline goal run --goal-file goal.txt --config goal-config.json --store-root F:/PipelineState/goals --run-id feature-001 --plan-only
idea-pipeline goal run --goal-file goal.txt --config goal-config.json --store-root F:/PipelineState/goals --run-id feature-001 --resume
```

Keep `storeRoot` outside the repository. It owns plans, isolated task snapshots,
coordination state and execution evidence. Resume reuses the saved plan and
completed nodes. It also checks a fingerprint of the selected repository content;
changing the goal, operator configuration or that content requires a new run ID.
Editing the saved workflow does not replace its locked compiled source. Task
snapshots and reports remain available in the store for inspection.

Add `--workflow-need-approval` to stop after a validated source is available and
wait for the user's explicit approval in the console's **Workflow source** view:

```bash
idea-pipeline goal run --goal-file goal.txt --config goal-config.json --store-root F:/PipelineState/goals --run-id feature-review --workflow-need-approval
```

The source view displays the complete YAML and supports editing, saving and
exporting a reusable file. Saving first validates the DAG, capability profiles,
write scopes and final verification contract, then compiles an immutable source
revision. Approval binds that exact source and compiled plan. Saving another
revision clears its approval, so the user must approve the updated source before
workers start. This requirement persists on `--resume`, even when the approval
flag is omitted. Once execution claims a revision, its source is frozen; export
another reusable version for a subsequent run instead of editing the running
plan. Directly editing a materialized store file does not alter the compiled
source; use the source view to save a validated revision.

Reuse one or more operator-selected YAML files with repeatable `--reuse-workflow`
options. The existing source is compiled directly, without calling the planning
model to rewrite it:

```bash
idea-pipeline goal run --goal-file goal.txt --config goal-config.json --store-root F:/PipelineState/goals --run-id feature-reuse-001 --reuse-workflow workflows/implementation.yaml --workflow-need-approval
idea-pipeline goal run --goal-file goal.txt --config goal-config.json --store-root F:/PipelineState/goals --run-id feature-reuse-002 --reuse-workflow workflows/backend.yaml --reuse-workflow workflows/frontend.yaml
```

Every selected file participates in execution. Multiple files are combined into
a flat DAG with namespaced task names and local result bindings. Their internal
dependencies remain intact. Disjoint write scopes permit concurrent execution;
cross-file overlapping writes are ordered, including the earlier workflow's
acceptance check before a later writer can replace its artifacts. The original
read-only verifiers become ordinary checks under the configured verifier profile;
one final `goal-verify` task checks the combined result after all checks complete.
The composed workflow must pass the same operator grants and validation rules as
a freshly planned workflow.

Each reused CLI run asks the configured planning agent to review the execution
evidence and propose a revised workflow, after workers have reached a terminal
state. This review uses the same trusted planner selection and planning timeout;
it cannot expand operator grants. An unavailable review agent records its error
alongside the execution evidence without replacing the current reusable version.
The programmatic runner also accepts a `reviewPlanner` hook; when omitted, its
deterministic review can apply the safe dependency simplification below.

Each reused run writes a retrospective from its committed events, task outcomes,
durations, retries, observed concurrency and final verification state, including
failed and cancelled runs. A safe optimization can remove only transitive
redundant dependency edges while preserving the complete ancestor relationship;
it does not remove required ordering merely because write scopes are disjoint.
Validated candidates are saved as separate immutable workflow versions alongside
their reviews, and the original operator files remain unchanged. A persistent
latest revision is selected on the next reuse with the same file selection and
operator configuration; changing a source file invalidates that selection.
Candidates are explicitly marked as not yet verified by execution and do not
claim a measured performance improvement. Approval, when requested, applies to
each newly selected revision before it runs. The review and reuse implementation
is maintained in [reuseWorkflow.ts](src/goal/reuseWorkflow.ts).

The same console can be delivered as an inline MCP mini app in Codex chat
history. [Mini app setup](docs/workflow-mini-app.md) describes the packaged
`workflow mini-app` stdio entry, its fixed-run connection and MCP registration.
The embedded view uses the same source editor, approval actions, agent output
and readable traces as the browser console.

For example, `goal-config.json` can select two Codex models and a Claude Code
reviewer on the same execution host:

```json
{
  "repoRoot": "F:/Projects/my-project",
  "planner": { "agent": "codex", "model": "YOUR_PLANNER_MODEL" },
  "agents": {
    "implementation": { "agent": "codex", "model": "YOUR_IMPLEMENTATION_MODEL", "capacity": 2 },
    "integration": { "agent": "codex", "model": "YOUR_INTEGRATION_MODEL", "capacity": 1 },
    "review": { "agent": "claude-code", "model": "YOUR_REVIEW_MODEL", "capacity": 1 }
  },
  "verifier": "review",
  "maxConcurrency": 3,
  "allowedWritePaths": ["src", "test"],
  "workspace": { "includePaths": ["src", "test", "package.json", "package-lock.json"], "maxBytes": 67108864 },
  "constraints": ["Preserve the public API and run the relevant regression checks."]
}
```

Replace the paths and model placeholders with selections configured and available
in your local CLIs. `verifier` names one of the configured profiles. Include the
files workers need for inspection and validation in `workspace.includePaths`;
omit it to snapshot the repository subject to the snapshot exclusions. Writable
paths are literal repository-relative file or directory scopes, not globs.
Configuration validation and defaults are maintained in
[configuration.ts](src/goal/configuration.ts).

Independent tasks with disjoint write scopes can run concurrently, bounded by
`maxConcurrency` and each profile's capacity. Tasks with overlapping write scopes
must declare ordering dependencies. Workers receive isolated snapshots, and
downstream tasks see applied upstream changes. Delivery checks the baseline file
hashes for the files being delivered before applying changes, so conflicting edits
to those files fail instead of being overwritten. Unrelated concurrent task
changes do not prevent delivery. Ordinary remote workspace delivery retains its
default check of all captured inputs. The scopes are checked collaboration boundaries;
they are not an operating-system sandbox.

The final read-only verifier depends on all tasks and must return an explicit
verification report with `verified: true` and evidence after acceptance checks
succeed. A successful agent process exit alone does not prove goal completion.
The runner instructs workers not to commit or push and does not automatically
commit or push their changes.

Automatic reusable-workflow reviews preserve node contracts, including literal
task instructions, coordination calls, per-attempt reports, acceptance checks,
profiles and input bindings. They may clarify workflow descriptions, reorder
displayed nodes and remove redundant dependencies while preserving ancestor
sets. Contract-changing proposals remain review errors and do not advance the
latest reusable revision; previously published revisions are checked against
their executed-source provenance before reuse. Change task behavior through the
source editor and explicitly approve that revision when approval is enabled.
Every worker attempt owns an isolated workspace and its own reserved report.

The packaged [agent-coordination skill](src/skills/agent-coordination/SKILL.md)
and Node client are supplied explicitly in each worker prompt. Workers send
messages, read their inbox and inspect task status through the central scheduler;
messages do not replace workflow dependencies. This version uses a loopback HTTP
scheduler and host-local agent resolution, so different local providers and
models can collaborate, but goal workers do not use remote stage routing or run
across machines. Ordinary remote workflows below retain their separate routing.
Pi receives shell guidance and a Bash-ready client command with quoted native
paths. Its `bash` tool uses Bash syntax on Windows too; an available `powershell`
tool uses PowerShell syntax. Native Windows paths use forward slashes in the
Bash command without guessing WSL drive mounts.
Codex invocations with a coordination session enable workspace sandbox network
access for that invocation so the client can reach the scheduler; this is a
general network-access setting, not a loopback-only network policy. Ordinary
Codex calls retain their existing configuration. See the invocation setup in
[codex.ts](src/adapters/codex.ts).

See [the architecture rationale](../../docs/architecture/autonomous-goal-orchestration.md)
for ownership and execution tradeoffs.

### Inspecting every node's agent output

Goal workers retain a separate append-only output journal for every node,
attempt and invocation. Codex, Claude Code, Pi, Copilot, OpenCode and registered
CLI adapters capture their complete exposed UTF-8 stdout/stderr before the
console log formatter shortens them. Journals also retain logs, progress,
adapter results, raw task reports and produced-source manifests. Failed and
cancelled attempts remain available; retries never replace the earlier output.

Read the latest attempt from an existing goal store:

```bash
idea-pipeline goal output --store-root F:/PipelineState/goals --run-id feature-001 --node implement
```

The response lists each invocation's reference. Use `--ref <reference>` to
select an earlier attempt and `--after <sequence> --limit <count>` to page through
complete events. `hasMore` identifies unread records; `complete` separately
indicates that capture has ended, not that the task succeeded. A task that never
started has no output. Older runs without journals are marked as not recorded;
previously shortened text cannot be reconstructed.

The [node reader](src/observability/goalNodeOutput.ts) provides the same selection
for a console and checks run/node/attempt ownership. Its source-artifact reader
uses recorded manifests and hashes, not arbitrary filesystem paths. Output
access does not require worker session credentials. A custom `AgentAdapter`
must publish exposed stream chunks through `onOutput` to support full capture.
Provider-internal content that a CLI does not emit is unavailable.

### Workflow execution console

Open the live read-only Web console for an existing goal or ordinary workflow:

```bash
idea-pipeline workflow view --store-root F:/PipelineState/goals --run-id feature-001
# Equivalent entry for a goal run:
idea-pipeline goal view --store-root F:/PipelineState/goals --run-id feature-001
```

The command prints a local URL and stays running until Ctrl+C. It uses an
available loopback port by default; `--port <number>` selects a specific port.
Run it alongside `goal run` or open it later to inspect retained records. Closing
the console does not cancel the workflow.

For goal runs, the console is available as soon as planning starts, before a
validated workflow exists. The planning Agent has its own captured output and
attempt selector, including planning failures and cancellation. When the plan
is validated, its execution nodes appear and the planning output remains
available. The planning stage is shown separately from the executable task
graph and does not count as a worker task.

The default Agent workspace streams the selected node's public thinking
summaries, assistant text and compact tool activities. **Trace / 杞ㄨ抗** combines
tool details, stdout/stderr, runtime logs, task reports and produced-file
manifests. Tool cards link to their readable tool details. Each invocation remains
independently selectable, including failed attempts and retries; switching
views preserves the selected attempt. Expand a recorded artifact to read its
hash-checked contents. The dependency graph, node lifecycle timeline and
central-scheduler messages link back to the same node selection.

Tool cards show the concrete file or program, execution state, command preview
and a bounded summary of the actual output on separate lines. Click a card to
open and focus that tool's Trace entry, including the complete command,
arguments, exit code when recorded, and output. JSON-encoded output becomes an
expandable field view; multiline text retains its real line breaks. Large and
nested values remain fully available. Original events and transport data are
retained verbatim in a separate, collapsed diagnostic section in Trace.

Assistant text and public thinking render common Markdown, including bold,
italic, inline code, code fences, headings, lists and quotes. Formatting updates
as streamed syntax completes. Raw HTML and images remain literal, while explicit
HTTP/HTTPS links open with isolated window access. Trace keeps the original
Markdown and exact tool/log output for inspection.

New output updates existing message and tool items. When reading earlier
content, the console preserves the reading position and offers a jump to the
latest output. Reconnection resumes from the last raw-event cursor. A stopped
capture without a completion footer is explicitly marked incomplete. Ordinary
workflow nodes without full journals show their existing lifecycle and result
with a recording-gap notice. Lifecycle start times describe workflow nodes;
they do not establish when an agent process acquired its execution resource.

The viewer is bound to the startup run and store. Its access link carries a
temporary viewer token; browser reads do not expose worker session credentials
or permit task dispatch. The implementation lives in the
[console service](src/console/server.ts), [run reader](src/console/readRun.ts)
and [conversation projector](src/observability/conversationProjection.ts).

## Daily remote-cli workflows

Run ordinary YAML workflows through the packaged entry point. It registers the
native `remote-cli` runner and its Codex, Claude Code and Pi templates, saves the
compiled plan and emits structured progress:

```bash
idea-pipeline workflow run workflow.yaml --config operator.json --input input.json --store-root /private/workflow-state --run-id task-001
idea-pipeline workflow run workflow.yaml --config operator.json --input input.json --store-root /private/workflow-state --run-id task-001 --resume
```

The operator chooses machines independently of command data in YAML:

```json
{
  "repoRoot": "/path/to/repository",
  "runners": {
    "remote-cli": {
      "fleetURL": "http://127.0.0.1:43129",
      "devices": ["token-machine-1", "token-machine-2"],
      "fallback": "local",
      "workspace": { "includePaths": ["src", "package.json"] },
      "preflight": { "command": "codex", "args": ["login", "status"] }
    }
  }
}
```

`preflight` is optional and should check the CLI used by that runner without
calling a model. Fresh, idle machines are tried in the specified order. Busy
machines queue within a bounded, cancellable wait; separate machines can run
in parallel. When no remote is available before dispatch, the default is local
execution; `wait` and `error` are alternative fallback settings. After dispatch,
failure or unknown process cleanup preserves the operation and blocks duplicate
execution on another machine. All controller processes must share the default
reservation root, or the same `NOMI_REMOTE_FLEET_STATE_DIR` override.

`--resume` reuses the saved plan and completed nodes; changed YAML, operator
configuration or input requires a new run ID. The existing idea stage commands
continue to use their stage workflow entry points.

## Persistent device pairing

The Site is a device directory. `/control` confirms pairing, revokes access and
shows registered machines and addresses; `/connect` provides the first-use kit.
The local Fleet still owns workflow communication, machine credentials and
runtime packages. Tasks, progress, packages and files go directly to its public
machine endpoint. Each remote has a separate channel, so revoking one does not
affect others.

The controller publishes its current address under a stable device ID and
signing key. The Connector verifies the signed address and challenges the device
on the same connection before sending link credentials. It queries the Site
again after a connection fails; an already verified, healthy machine channel
continues even when the Site is unavailable. Site credentials are used only for
discovery. Registered online status is a heartbeat observation, not proof of
reachability, CLI authentication or remaining quota.

The current public endpoint uses cloudflared. Data bypasses the Site application
but still traverses the tunnel provider; this is not a physical peer-to-peer
transport. Address discovery does not itself make a machine reachable through
NAT. Saved identity, background Helper, reconnect and verified runtime updates
continue after the interactive Agent session ends.

Build and publish the three runtime packages with `nomi-fleet pack --repo-root
/path/to/nomi --out /private/fleet/runtime`. Point the private controller config
at its `runtime.json`, then use `nomi-fleet serve --config /private/controller.json`.
For an installed controller and gateway, `nomi-fleet install`, `start`, `status`
and `uninstall` accept `--state-dir`; startup occurs in the user's login/session.

`nomi-fleet export-connector --state-dir /private/fleet --out /private/new-kit`
creates a six-file first-use kit (`connect.cjs`, `connector.cjs`, `client.cjs`,
`service.cjs`, `private-json.cjs` and `site-access.json`). The owner can also
download the published kit from `/connect`. It contains private Site access
when required and the pinned controller identity, so transfer it only to the
intended machine. There run `node connect.cjs --state-dir /private/remote-state`.
Approve its device code once in `/control`; the Connector then downloads and
installs the three runtime packages from the controller machine, without the
Site storing or forwarding them. Future restarts use the same identity.
Default startup registration is user scoped. For a disposable test use
`--no-autostart`; `--foreground` keeps supervision in the current process.
No agent CLI is installed or signed in automatically.

Address changes preserve task identities and durable execution records.
Idempotent message and content-addressed file retries do not launch a model
again; an ambiguous non-idempotent request is not automatically replayed.

Executable mappings that need to survive login startup can be imported once
with `--commands-file /private/commands.json`. This file maps logical executable
names to literal `command` and optional `prefixArgs`; it is host configuration,
independent of agent products. Direct executable names/paths remain supported.
The remote uses its own CLI login, while the local machine observes output,
elapsed time, busy/ready status and file return. Connectivity alone does not
prove CLI authentication or remaining model quota.

Implemented configuration contracts are maintained in
[workflow entry](src/cli/workflowRun.ts), [selection](src/remote/fleetRouting.ts),
Fleet (`@nomi/agent-link/fleet`) and
Connector (`@nomi/agent-link/connector`). Directory and transport behavior live
in the optional agent-link directory Worker,
client (`@nomi/agent-link/client`) and execution journal (`@nomi/agent-link/execution`).
More first-use options are in the
[remote setup guide](docs/remote-agent-setup.md).

Repository-level idea orchestration built on `@nomi-ai/workflow`. It provides five independently executable stage workflows—author, elevate, start, dispatch and done—plus a CLI that receives all repository-specific paths and defaults from its consumer.

The package can modify a consumer repository, but it does not import Nomi client or Gateway internals. Idea state lives in the injected state directory; delivery receipts and locks also use Git administrative directories. Fresh CLI processes communicate through files, git branches/worktrees and pull requests.

```bash
idea-pipeline --repo-root /path/to/repo author "capture this idea"
idea-pipeline --repo-root /path/to/repo elevate <id>
idea-pipeline --repo-root /path/to/repo start <id> --current
idea-pipeline --repo-root /path/to/repo start <id> --worktree --json
idea-pipeline --repo-root /path/to/repo start <id> --claim-only --json
idea-pipeline --repo-root /path/to/repo start <id> --worktree --publish-claim --json
idea-pipeline --repo-root /path/to/repo dispatch --pick <id>
idea-pipeline --repo-root /path/to/repo done <id>
idea-pipeline --repo-root /path/to/repo cleanup <id>
```

### Disk cleanup without finalizing an idea

`cleanup <id>` previews the exact sibling `../nomi-idea-<id>` directory.
In Nomi, use `npm run ideas:cleanup -- <id>`. Add `--apply` to remove a
registered, unlocked, clean worktree. Tracked and untracked changes block
removal. Git branches remain available; this command does not merge, commit,
push, promote ideas or determine whether the work has been merged.

If Git already removed the registration but left files on disk, inspect the
preview and use `--residual --apply` to explicitly delete that residual directory.
Git cannot verify residual files for uncommitted work. Preserve anything needed
first, including ignored logs, APKs and generated outputs: cleanup deletes the
whole target directory. Run it from the main worktree. Arbitrary paths, target
links/junctions, foreign `.git` entries and mismatched branches are rejected.
Nested symlinks are unlinked without traversing their targets. Deletion failures
are reported, with no automatic recursive fallback from failed Git removal.

`--state-dir` and `--validate-command` override the default `ideas` directory and `npm run validate` command. Agent/model choices are resolved from explicit CLI flags, idea frontmatter, user preferences, then consumer configuration.

The repository exposes two separate end-to-end skills: one for unattended CLI
pipeline execution and one for current-agent execution. There is no mixed-mode
skill. When no chain was selected, the conversation agent asks before doing
idea work and never silently switches after selection.

The current-agent skill calls `start` with an explicit location. `--worktree
--json` is the default isolated path: it
atomically claims the plan, creates an ordinary Git worktree and returns a
host-neutral implementation handoff. `--claim-only --json` stops after creating
the claim branch for an external host that must create its own worktree. Neither
path launches a CLI implementation agent. There is no agent-specific worktree
type or compatibility alias.

Claims stay local unless `--publish-claim` is explicitly supplied with
`--worktree` or `--claim-only`. Publication uses an atomic push that requires
the remote branch to be absent, then configures `origin/auto/idea-<id>` as the
upstream. A competing publisher therefore fails instead of treating an
identical commit as success. Publish failures remove the newly-created local
claim; later worktree-creation failures roll back both local and remote claims.
Other clones see the status in `list` after fetching, while every isolated
start performs a live remote check even without a prior fetch. CLI `dispatch`
uses the same start lifecycle with a published claim, then owns external agent
execution, validation, commit, push and PR orchestration. Both chains use
`done` for final promotion, integration and workspace cleanup.

In the CLI chain, `author` launches a configured author worker. The worker
writes the spark directly; re-entering `author` is blocked to prevent recursive
agent launches. In the current-agent chain, the current conversation writes and
elevates the idea directly without calling `author` or `elevate`.

Unrelated source-worktree changes do not block isolated starts and are never
copied into the new worktree; the handoff reports them explicitly. A
missing, uncommitted or modified idea file does block the claim. Claim refs are
created with an atomic compare-and-swap, queue picking skips locally claimed
ideas, and `list` reports their claim branch so concurrent tasks do not silently
start the same plan twice.

## Delivery and failure recovery

Dispatch keeps its worktree, claim branch and implementation on agent, validation,
commit-hook, push or PR failure. It never resets failed work or automatically
removes its remote branch. The CLI reports a nonzero exit code for incomplete
delivery: `2` for exhausted implementation/validation attempts, `3` for push
failure, `4` for PR failure, and `130` for cancellation. Other failures use `1`.
The idea's `result.status: implemented` records implementation completion;
`awaiting-review` in the delivery receipt means push and PR creation succeeded.
This is separate from `done`, which is committed by finalization.

The returned delivery result includes the branch, worktree, commit, PR URL when
known, and receipt path. Receipts live under the worktree's Git administrative
directory (`git rev-parse --absolute-git-dir`), in `nomi-pipeline/dispatch.json`,
so saving a receipt does not dirty the committed implementation. Use the retained
checkout to inspect and repair failures. Dispatch does not silently reclaim or
rerun a previously claimed idea. If delivery stopped after push, reconcile the
existing branch/PR before creating another PR.

Invoke `done <id>` only after approval to finalize the PR; this invocation is
the approval boundary, and the command does not query GitHub review approval.
It requires the PR's registered isolated worktree, promotes the idea there,
fetches and rebases onto the latest
`origin/master`, repeats affected lint/typecheck and `test:changed` against that
baseline, publishes with a lease, and squash-merges the exact validated HEAD.
`NOMI_IDEA_PIPELINE_BASE_BRANCH` selects another consumer's target branch.
Validation checks the completion plan for uncovered paths; add targeted test
declarations or supply a consumer validator before unattended merge. Validation
or target-advancement failures retain the branch and a HEAD-bound rebase receipt
for retry. A changed PR head blocks merge. Local source HEAD, index and files
are never synchronized or used as a fallback; the old `--no-merge` / `--no-push`
fallback options are rejected. A local non-bare origin is rejected before
publication to avoid writing another checkout's refs.

The final base check and GitHub merge are separate operations. Matching the PR
HEAD does not make the target-branch check atomic; concurrent target updates
require a future server-side integration policy.

After confirmed merge, cleanup verifies clean tracked/untracked state, ignored
artifacts, branch ownership and process use. It never uses forced worktree removal
or recursive fallback. Cleanup failure returns `5` with `merged-cleanup-pending`;
rerunning `done` reconciles cleanup without repeating the merge. On Windows the
pipeline cannot reliably establish other processes' working directories, so it
retains the checkout with this status. Stop its owned services, preserve required
ignored artifacts, and use the explicit `cleanup` preview/apply flow, then rerun
`done` to reconcile remaining branch cleanup. That cleanup command only accepts
the pipeline's fixed sibling directory; an externally created checkout must be
removed through its owning worktree manager. On other hosts an unavailable or
inconclusive `lsof` check also retains the checkout.

The GitHub, agent, validation and process-use boundaries are injectable for local
consumer integration and tests. Regression fixtures use disposable local bare
repositories and fake GitHub responses; they never launch a real agent or create
a real PR. Finalization fixtures also inject validation and process-use checks:
they verify ordering and command contracts, not real branch protection or merge.

## Selecting CLI agents

Agent selection uses a logical ID. Built-ins include `codex`, `claude-code`,
`pi`, `copilot` and `opencode`; `mock` remains the deterministic dry-run
adapter. A consumer can register another CLI under its own ID. The pipeline
does not install or sign in to these tools: prepare their executable and
authentication on the machine that will execute the stage.

```bash
idea-pipeline --repo-root /path/to/repo author "capture this idea" --agent claude-code
idea-pipeline --repo-root /path/to/repo dispatch --pick <id> --agent pi --model provider/model
idea-pipeline --repo-root /path/to/repo prefs set-default-agent team-cli
```

Use model IDs accepted by the selected installed CLI. CLI flags override idea
frontmatter and preferences. Claude Code, Pi and custom CLIs do not inherit the
Copilot/OpenCode model menu; when no model is selected, their CLI configuration
provides the default. OpenCode still requires an explicit model.

For controlled Pi runs, the execution host can set
`NOMI_IDEA_PIPELINE_PI_NO_EXTENSIONS=1` to pass `--no-extensions` for that
invocation. This avoids loading optional user extensions during an integration
check; the default continues to use the local Pi configuration. It does not
change Pi's credential storage requirements. Existing CLI credentials and
runtime state must be accessible to the process that executes the stage.

For a generic CLI, set `NOMI_IDEA_PIPELINE_CLI_AGENTS` on its execution host to
JSON such as this. The executable and flags are examples for a consumer-owned
tool; replace them with that tool's actual noninteractive entrypoint.

```json
{
  "team-cli": {
    "command": "node",
    "args": ["/opt/team-agent/agent.cjs", "--non-interactive"],
    "prompt": "stdin",
    "modelArgs": ["--model"]
  }
}
```

For example, save it as a private host configuration file `cli-agents.json` and
load it in PowerShell with
`$env:NOMI_IDEA_PIPELINE_CLI_AGENTS = Get-Content -Raw ./cli-agents.json`.
On Windows, use the actual `.exe`, or `node` plus an absolute script path such
as `F:/AgentTools/team-agent/agent.cjs`. Generic `.cmd`/`.bat` launchers are not
converted into shell commands. Built-in npm CLI entrypoints are handled by
their installed-package resolvers. A missing entrypoint fails without an
installation or shell fallback.

The generic adapter uses process exit code as its success contract: exit `0`
with no cancellation, transport or process error means the CLI completed.
This does not establish that its produced changes satisfy the task. Add caller
validation for those artifacts. Built-ins with structured output also check
their terminal protocol; token usage is returned only when the CLI reports it,
and the generic text adapter does not estimate usage. Configuration details and
validation rules live in the [CLI registry implementation](src/adapters/cliAgent.ts)
and [launcher resolver](src/adapters/cliTransport.ts).

### Workflow node selection

For remote execution, register one `createRemoteCliWorkflowCapability`.
The workflow supplies `command`, literal `args` and optional `stdin`; the
caller fixes the remote target, source checkout and time limit. There is no
agent enum in this capability. Use the native `type: remote-cli`; commands execute without an implicit shell.
An explicit shell command is possible when the workflow describes one.

The packaged `codex`, `claude-code` and `pi` templates belong to this node
type's own `RemoteCliTemplateRegistry`. Their CLI flags are visible in
[remote-cli-templates](src/remote-cli-templates). Register them once, then
explicitly select their name and version on the node:

```yaml
name: remote-implementation
version: "1"
description: Implement one task using a reusable remote CLI template
input:
  type: object
  properties:
    prompt: {type: string}
  required: [prompt]
  additionalProperties: false
output:
  type: object
  properties:
    implementation: {type: object}
  required: [implementation]
  additionalProperties: false
outputs:
  implementation: {node: implement}
nodes:
  - name: implement
    type: remote-cli
    template: {name: claude-code, version: "1"}
    inputs:
      prompt: {input: prompt}
      modelArgs: {value: ["--model", "sonnet"]}
```

Omit `modelArgs` to use the CLI's configured model. These arguments are passed
literally; use names supported by the installed CLI. To support another tool,
register another dedicated CLI template or use a `type: remote-cli` node with
explicit command inputs. No helper code change is required. For example:

```yaml
- name: invoke
  type: remote-cli
  inputs:
    command: {value: team-agent}
    args: {value: ["--non-interactive"]}
    stdin: {input: prompt}
```

CLI templates are distinct from ordinary workflow definitions. They contain
`type: remote-cli`, name, version, description, an input schema, and an `inputs`
mapping to command arguments/stdin. They contain no workflow nodes. A template
reference always specifies a version; compilation locks the full template and
its digest. Execution and recovery use that locked copy.

This example compiles the plan. The package requires
`NOMI_IDEA_PIPELINE_REPO_ROOT` before import, so initialize it before loading
the pipeline package:

```javascript
import fs from 'node:fs';
import { compileWorkflowPlan, MemoryWorkflowStore, WorkflowRegistry, RemoteCliTemplateRegistry } from '@nomi-ai/workflow';

const taskCheckout = '/path/to/task-checkout';
process.env.NOMI_IDEA_PIPELINE_REPO_ROOT = taskCheckout;
const { createRemoteCliWorkflowCapability, registerRemoteCliTemplates } =
  await import('@nomi-ai/idea-pipeline');

const capabilities = [createRemoteCliWorkflowCapability({
  repoRoot: taskCheckout, timeoutMs: 30 * 60 * 1000,
  target: {
    type: 'agent-link', configFile: '/private/agent-link/controller.json',
    peerId: 'paired-peer-id', storeDir: '/private/agent-link/commands',
  },
})];
const store = new MemoryWorkflowStore();
const registry = new WorkflowRegistry(store);
const remoteCliTemplates = new RemoteCliTemplateRegistry(store);
await registerRemoteCliTemplates(remoteCliTemplates);
const plan = await compileWorkflowPlan(fs.readFileSync('remote-implementation.workflow.yaml', 'utf8'), {
  registry, remoteCliTemplates, capabilities,
  policy: { allowedEffects: ['process.execute', 'filesystem.write'] },
});
```

Use a persistent workflow store for resumable production runs. The capability
emits `command.log` and `command.progress`, returns actual stdout/stderr, and
applies validated file differences after confirmed completion. A nonzero exit,
cancellation or unconfirmed cleanup fails the capability. Exit zero establishes
process completion; add business validation for task correctness. The generic
runner does not parse model output or estimate token usage.

The remote host supplies installed executables, authentication and permissions.
Its isolated task directory is not an OS sandbox. Windows npm launchers can use
the host-local `NOMI_REMOTE_COMMAND_ALIASES` mapping, for example:

```json
{"team-agent":{"command":"node","prefixArgs":["F:/AgentTools/agent.cjs"]}}
```

The YAML still binds `command` to `team-agent` and owns all task flags. Aliases do
not forward credentials or add a backend registry to the protocol. Existing
pipeline `--agent` adapters and `createCliAgentWorkflowCapability` remain
available for existing consumers. New generic workflows use
[remoteCliWorkflow.ts](src/remoteCliWorkflow.ts) and
[remoteCliTemplates.ts](src/remoteCliTemplates.ts). `remote-cli` runners carry
type metadata: `code` and `llm` nodes cannot call them, and a remote CLI node
cannot call an ordinary code capability.

## Agent-planned workflows

The package exports `createAgentWorkflowPlanner`, which accepts a logical
`selection: { agent, model? }` or a caller-owned `AgentAdapter` to implement the
planning contract in `@nomi-ai/workflow`. The logical selection uses the same
stage-aware route as `getAgent`; a planner can therefore use a remote-only CLI.
Give it a private planning directory inside the task's isolated
checkout. Each attempt has its own `request.json`; successful proposals also
retain `proposal.json` and readable `workflow.yaml`. Concurrent tasks do not
share output files. Planning-only instructions are a behavior contract, not a
process sandbox; the caller must isolate the adapter's local CLI permissions.

`runAgentPlannedWorkflow` composes planning and execution with the caller's
capabilities, registry, policy and task input. It saves and validates the plan
before invoking any capability. The planner sees reusable definitions and the
caller policy; diagnostics are fed back with a bounded retry count. A planner
does not gain authority to commit or publish merely by naming those operations.
Only include authorized capability implementations in the catalog.

Existing idea stage workflows continue to use their current business context.
They are not silently replaced by model-generated graphs. The new entry is for
tasks with explicit JSON capability contracts. Existing registered definitions
can be nested, and `optimizeWorkflow` accepts an independent business evaluator
before promoting a candidate. See the runnable `examples/planned-workflow.mjs` in the sibling workflow source checkout
and [design boundaries](docs/architecture/standalone.md).

## Remote agent stages

For a handoff to the agent on another computer, use the
[remote setup guide](docs/remote-agent-setup.md). It covers runner deployment,
agent-link preparation, package exchange, SSH alternatives and a token-free smoke test.

With an existing paired agent-link connection, install the three runtime
packages (`@nomi-ai/workflow`, `@nomi/agent-link`, `@nomi-ai/idea-pipeline`) on the
remote machine, then replace its passive message receiver with:

```bash
node /opt/nomi-runner/node_modules/@nomi-ai/idea-pipeline/bin/idea-pipeline.cjs remote-helper --config /private/peer.json --store-root /private/helper-state --workspace-root /srv/nomi-stages
```

Keep this process running, and retain its state directory across restarts.
It receives workflow commands and launches CLI subprocesses without an
interactive agent session. Pair credentials stay in private host files.
Each mailbox has one ACK consumer; do not run onboarding or another passive
receiver with the same credentials concurrently. The controller command
proxy owns its private cursor while a command is active. On both sides,
messages are persisted before ACK. The helper records execution identity
before launch, replays completed results, and rejects uncertain restarted
executions rather than invoking them twice.

Use `type: "agent-link"`, `configFile`, `peerId` and optional `storeDir` in
the trusted target configuration. Commands and results use SHA-256 checked
artifacts; progress uses live messages. Heartbeats renew a bounded connection
lease, and expiration cancels the owned command. The helper runs one command
at a time. The generic workflow capability also declares a serial resource
by default so simultaneous nodes do not compete for one controller mailbox.

The local workflow remains in control. Configure only the agent stages that
should use another machine's existing CLI account: `author`, `elevate`,
`refine`, `dispatch` (including repair attempts), or `planning`. Validation,
Git operations and delivery run locally. Unconfigured stages and dry-run/mock
execution stay local; a failed remote call never falls back to local tokens.

Build/install the same pipeline version on the remote machine and sign in to
the desired agent there. For the SSH alternative, the connection launches one
temporary stage process. Its workspace root must be writable on that host.
For this Windows checkout, keep temporary task directories on the configured
non-C drive, for example `F:/CodexWorktrees/remote-stages`.

Set `NOMI_IDEA_PIPELINE_REMOTE_CONFIG` to JSON, or add `remoteAgents` with the
same contents to the consumer's `idea-pipeline.config.json`:

```json
{
  "targets": {
    "token-box": {
      "type": "ssh",
      "host": "configured-ssh-alias",
      "remoteCommand": "node /opt/project/vendor/nomi-ai/idea-pipeline/bin/idea-pipeline.cjs remote-agent --stdio --workspace-root /srv/nomi-stages"
    }
  },
  "stages": {
    "planning": "token-box"
  }
}
```

SSH uses batch mode and strict host-key checking. Provision the SSH alias,
authentication and host trust beforehand; the pipeline does not prompt or
change them. `remoteCommand` is an operator-owned fixed launcher, with quoting
appropriate to the remote shell. Prompts and file contents travel on stdin,
never inside the shell command. Account environment variables are not forwarded.
The file manifest uses relative paths; any caller paths in the original prompt
must be resolved inside the snapshot. The remote CLI uses its own environment and login.

Ordinary input captures tracked and non-ignored untracked files; private
non-Git planning directories are captured recursively. Credential directories,
actual `.env` files, build caches and active `in-progress/<id>.log` files are
excluded. An existing `.commit-summary.md` is
always supplied so repair attempts can update it. Other ignored files retain
the ordinary capture rules. Input/output workspace bytes
are limited to 64 MiB. Configure target `includePaths` with relative source
files/directories to narrow a large repository before routing implementation
stages. The selection is relative to that invocation's working directory, so
planning targets should capture their private `request.json` directory rather
than use repository source paths. Paths not supplied are unavailable remotely;
remote stages do not install dependencies or build merely as preparation.

Progress appears immediately in the existing console/run log: preparation,
agent logs, heartbeat/elapsed time, collection and local application. Consumers
can observe the same progress through `AgentRunInput.onProgress`; CLI-reported
token usage is returned in `AgentRunResult.usage`. Progress is not a percentage
estimate. Remote workflows cannot advance the caller's lifecycle.

After a complete result and successful transport exit, the caller verifies
the source baseline and every returned file before applying changes. Binary,
new and deleted files are supported; paths outside the working directory,
links and conflicting local edits are rejected. Failed or rejected returned
edits are retained under the task's `.cache/remote-agent-results/`, and the
result identifies their artifact path. Incomplete transfers are never applied.
On Windows, POSIX executable-bit changes cannot be persisted in the filesystem;
they require explicit handling by the consumer's later Git submission step.

Cancellation is sent through stdin and acknowledged by a terminal result.
Closing the connection triggers cancellation on the helper. If the grace
period expires without confirmation, the local call fails and reports that
remote termination is unknown. A remote process that cannot be confirmed
stopped keeps its temporary workspace for diagnosis.

For another authenticated transport or an offline subprocess fixture, a target
may instead use `type: "command"`, `command` and an `args` array. The launcher
must implement the same JSONL protocol; it is spawned without a local shell.
Consumers can directly wrap an agent with `createRemoteAgentAdapter`, or use
`getAgent` and the configured stage routes. Implemented contracts live in
[adapter types](src/agentAdapter.ts), [routing](src/remote/routing.ts),
[protocol](src/remote/protocol.ts) and [one-shot helper](src/remote/stdio.ts).
