import type { WorkflowDefinition } from '@nomi-ai/workflow';
import { goalScope, scopeContains, type GoalConfiguration } from './configuration';

/** Validate collaboration contracts before registering or starting any agent. */
export function validateGoalWorkflow(definition: WorkflowDefinition, configuration: GoalConfiguration): void {
  if (!definition.nodes.length || definition.nodes.length > 128) throw new Error('Goal workflow requires 1 to 128 tasks');
  const tasks = new Map(definition.nodes.map(node => [node.name, node]));
  const ancestors = (name: string, visited = new Set<string>()): Set<string> => {
    for (const parent of tasks.get(name)?.depends_on ?? []) {
      if (parent === name || visited.has(parent)) continue;
      visited.add(parent); ancestors(parent, visited);
    }
    return visited;
  };
  const scopes = new Map<string, string[]>();
  const checks = definition.nodes.filter(node => node.function === 'goal-verify');
  if (checks.length !== 1) throw new Error('Goal workflow requires exactly one goal-verify task');
  for (const node of definition.nodes) {
    if (node.type !== 'code' || !node.function || (node.function !== 'goal-verify' && !Object.hasOwn(configuration.agents, node.function))) {
      throw new Error(`${node.name}: goal tasks must use configured agent capabilities`);
    }
    if (node.when || (node.trigger_rule && node.trigger_rule !== 'all_success')) throw new Error(`${node.name}: goal tasks require unconditional all_success execution`);
    if (!node.inputs || !('value' in (node.inputs.task ?? {})) || typeof (node.inputs.task as {value?:unknown}).value !== 'string'
      || !String((node.inputs.task as {value:unknown}).value).trim()) throw new Error(`${node.name}: task must be a nonempty literal description with acceptance criteria`);
    const scope = node.inputs.writeScope, readOnly = node.inputs.readOnly;
    if (!scope || !('value' in scope) || !Array.isArray(scope.value) || scope.value.length > 256
      || !readOnly || !('value' in readOnly) || typeof readOnly.value !== 'boolean') throw new Error(`${node.name}: declare literal writeScope and readOnly`);
    const paths = scope.value.map(goalScope);
    if ((readOnly.value && paths.length) || (!readOnly.value && !paths.length)) throw new Error(`${node.name}: readOnly tasks have no writeScope; writing tasks require one`);
    if (node.function === 'goal-verify' && !readOnly.value) throw new Error('goal-verify must be readOnly');
    for (const item of paths) if (!configuration.allowedWritePaths.some(allowed => scopeContains(allowed, item))) throw new Error(`${node.name}: writeScope exceeds operator grants`);
    scopes.set(node.name, paths);
  }
  const verification = checks[0]!;
  const verifiedTasks = ancestors(verification.name);
  for (const task of definition.nodes) if (task !== verification && !verifiedTasks.has(task.name)) throw new Error(`goal-verify must depend on every task; missing ${task.name}`);
  if (!Object.values(definition.outputs).some(binding => 'node' in binding && binding.node === verification.name)) throw new Error('Goal outputs must expose the verification result');
  for (const [left, leftScopes] of scopes) for (const [right, rightScopes] of scopes) {
    if (left >= right || ancestors(left).has(right) || ancestors(right).has(left)) continue;
    if (leftScopes.some(a => rightScopes.some(b => scopeContains(a, b) || scopeContains(b, a)))) {
      throw new Error(`Parallel tasks ${left} and ${right} have overlapping writeScope; add a dependency or disjoint scopes`);
    }
  }
}
