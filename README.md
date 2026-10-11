# @nomi-ai/idea-pipeline

Private source repository: [miracleStone/idea-pipeline](https://github.com/miracleStone/idea-pipeline). Its workflow dependency is hosted at [miracleStone/workflow](https://github.com/miracleStone/workflow). npm names remain `@nomi-ai/idea-pipeline` and `@nomi-ai/workflow`; consumer source paths remain `vendor/nomi-ai/idea-pipeline` and `vendor/nomi-ai/workflow`. See [integration and configuration](docs/architecture/standalone.md).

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
