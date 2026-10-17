import { compileWorkflowPlan, contentHash, WorkflowRegistry, type WorkflowCapability } from '@nomi-ai/workflow';
import { createWorkflowReview } from '../../src/goal/workflowReview';
import { createConsoleFixture } from './consoleFixture';

/** Actual saved review and compiler, with capabilities that cannot invoke any model. */
export async function createMiniAppReviewFixture(storeRoot: string) {
  const fixture = await createConsoleFixture({ storeRoot, runId: 'mini-app-review' });
  const yaml = await fixture.store.getArtifact(fixture.plan.workflows[fixture.plan.root]!.yamlRef);
  const capabilities: WorkflowCapability[] = await Promise.all(Object.values(fixture.plan.capabilities).map(async lock => ({
    ...JSON.parse(await fixture.store.getArtifact(lock.hash)), execute: async () => { throw new Error('Review fixture never launches workers'); },
  })));
  const compile = (source: string) => compileWorkflowPlan(source, { registry: new WorkflowRegistry(fixture.store), capabilities, policy: { allowedEffects: [] } });
  const review = await createWorkflowReview({ store: fixture.store, runId: fixture.runId, goalHash: contentHash('Mini app user approval fixture'), configHash: contentHash('Offline compiler'), plan: fixture.plan, yaml, approvalRequired: true });
  return { ...fixture, yaml, compile, review };
}
