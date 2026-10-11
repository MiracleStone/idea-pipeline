import fs from 'node:fs';
import path from 'node:path';

import type { RegisteredRemoteCliTemplate, RemoteCliTemplateRegistry } from '@nomi-ai/workflow';

export const REMOTE_CLI_TEMPLATE_NAMES = ['codex', 'claude-code', 'pi'] as const;
export type RemoteCliTemplateName = typeof REMOTE_CLI_TEMPLATE_NAMES[number];

const filenames: Record<RemoteCliTemplateName, string> = {
  codex: 'codex.yaml',
  'claude-code': 'claude-code.yaml',
  pi: 'pi.yaml',
};

/** The returned YAML belongs only to the remote-cli template namespace. */
export function loadRemoteCliTemplate(name: RemoteCliTemplateName): string {
  if (!Object.hasOwn(filenames, name)) throw new Error(`Unknown remote-cli template: ${name}`);
  // The package build injects module-relative __dirname in its ESM bundle too.
  return fs.readFileSync(path.join(__dirname, 'remote-cli-templates', filenames[name]), 'utf8');
}

/** Explicitly register templates; named callers pin their chosen template version. */
export async function registerRemoteCliTemplates(registry: RemoteCliTemplateRegistry): Promise<RegisteredRemoteCliTemplate[]> {
  const registered: RegisteredRemoteCliTemplate[] = [];
  for (const name of REMOTE_CLI_TEMPLATE_NAMES) registered.push(await registry.register(loadRemoteCliTemplate(name)));
  return registered;
}
