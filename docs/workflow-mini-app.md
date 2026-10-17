# Workflow mini app

The workflow console can run as a local MCP Apps resource instead of a browser tab. It bundles the same console HTML, CSS, conversation renderer, graph, source editor, and readable traces. Its iframe uses the MCP Apps `postMessage` bridge; it cannot make direct network requests. The local process binds to one saved run or one explicitly supplied live console URL.

Build this source checkout first (consumer workspaces can select `@nomi-ai/idea-pipeline`):

```bash
npm run build
```

For an existing saved run, start the MCP stdio process with:

```bash
node bin/idea-pipeline.cjs workflow mini-app \
  --store-root /absolute/path/to/existing/store --run-id your-run-id
```

When the CLI is waiting for workflow approval, connect to its printed console URL so the mini app uses that live process's source-compilation and approval callbacks:

```bash
node bin/idea-pipeline.cjs workflow mini-app \
  --console-url 'http://127.0.0.1:PORT/#ACCESS_FRAGMENT'
```

These two modes are mutually exclusive. The URL must be a loopback HTTP URL with the console's access fragment. Keep the fragment private; the MCP process never puts it in model-visible tool metadata or the UI resource. A saved-run viewer can display source and download it; source editing requires the live CLI's compiler callback. Approval remains tied to the exact source and plan hashes and revision shown to the user.

To register it with Codex, add a stdio MCP entry using the real package path and your existing store/run. For this checkout, a configuration has this shape:

```toml
[mcp_servers.nomi_workflow]
command = "node"
args = ["/absolute/path/to/idea-pipeline/bin/idea-pipeline.cjs", "workflow", "mini-app", "--store-root", "F:/path/to/your/store", "--run-id", "your-run-id"]
```

Alternatively replace the final four arguments with `"--console-url", "http://127.0.0.1:PORT/#ACCESS_FRAGMENT"` for the current live CLI viewer. This repository does not modify global Codex configuration or install the server automatically. Use Codex's supported MCP configuration/connection flow, then start a chat with the server available and ask it to call `workflow_console_view`.

`workflow_console_view` is model-visible and returns the saved snapshot plus `_meta.ui.resourceUri`. The resource declares `text/html;profile=mcp-app` and requests an initial inline display. `workflow_console_read` and `workflow_console_action` are app-only tools. The action tool accepts only the source-save and approval endpoints, and is called by explicit UI actions; an agent must never approve a workflow automatically.

Actual placement depends on the host's MCP Apps support and its display-mode policy. Protocol and browser bridge tests verify the local implementation; they do not constitute a claim that a newly configured server has already been loaded into the current Codex chat. Plain MCP clients still receive a text and structured-data result.

Sources: [OpenAI UI guide](https://developers.openai.com/plugins/build/chatgpt-ui), [MCP Apps specification](https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/draft/apps.mdx), and [OpenAI display mode extensions](https://github.com/openai/mcp-extensions/blob/main/docs/spec.md#display-modes).
