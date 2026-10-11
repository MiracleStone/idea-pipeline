/** Reusable execution adapters without idea lifecycle configuration. */
export { createCliAgentWorkflowCapability, type CliAgentWorkflowCapabilityOptions } from './cliAgentWorkflow';
export { createRemoteCliWorkflowCapability, type RemoteCliWorkflowCapabilityOptions } from './remoteCliWorkflow';
export { createRemoteAgentAdapter, createRemoteCommandAdapter, type RemoteAgentAdapterOptions, type RemoteCommandAdapterOptions, type RemoteAgentTarget } from './remote/remoteAdapter';
export { runWorkspaceCommand, type CommandInvocation, type CommandRunResult, type WorkspaceCommandOptions } from './remote/command';
export { runRemoteCommandHelper, type RemoteCommandHelperOptions } from './remote/linkHelper';
export { runRemoteCommandProxy, type RemoteCommandProxyOptions } from './remote/linkProxy';
export type { AgentLinkProvider } from './remote/optionalAgentLink';
