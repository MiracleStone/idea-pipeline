import { isPipelineAgentId, type PipelineAgentId, type AgentAdapter } from '../agentAdapter';
import { getLocalAgent } from './local';
import { routeAgent } from '../remote/routing';
export function getAgent(id: PipelineAgentId): AgentAdapter {
  if (!isPipelineAgentId(id)) throw new Error(`Invalid agent identifier: ${String(id)}`);
  return routeAgent({ id, run: input => getLocalAgent(id).run(input) });
}
