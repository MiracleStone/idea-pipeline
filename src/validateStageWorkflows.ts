import fs from 'node:fs';
import path from 'node:path';

import { loadWorkflow, validateWorkflowYaml, type NodeHandler, type WorkflowContext } from '@nomi-ai/workflow';

const STAGES = {
  author: ['author', 'writeIdea'],
  elevate: ['assertSpark', 'refine', 'writeBack'],
  start: ['assertPlan', 'claimInProgress', 'prepareWorktree'],
  dispatch: ['assertPlan', 'prepareWorktree', 'executeAgent', 'validateAndRepair', 'commitPushPr'],
  done: ['assertPrReady', 'review', 'promoteDone'],
} as const;

const workflowDir = path.join(__dirname, 'workflows');
const noop: NodeHandler<WorkflowContext, never> = async () => ({});
const namedWorkflows = new Set(Object.keys(STAGES).map((stage) => `idea-pipeline-${stage}`));

export function validateStageWorkflows(): void {
  for (const [stage, functionNames] of Object.entries(STAGES)) {
    const file = path.join(workflowDir, `idea-pipeline.${stage}.workflow.yaml`);
    const source = fs.readFileSync(file, 'utf8');
    const codeOps = Object.fromEntries(functionNames.map((name) => [name, noop]));
    const errors = validateWorkflowYaml(source, {
      toolSets: new Set(),
      toolNames: new Set(),
      codeOps: new Set(functionNames),
      dynamicRefPrefixes: [],
      staticKeys: new Set(),
      namedWorkflows,
    }, path.basename(file));
    if (errors.length > 0) throw new Error(errors.join('\n'));
    const workflow = loadWorkflow(source, { codeOps });
    for (const node of workflow.nodes) {
      if (node.id.startsWith('assert-') && node.type !== 'code') {
        throw new Error(`${path.basename(file)}: ${node.id} must be a deterministic code-op`);
      }
    }
  }

  const topFile = path.join(workflowDir, 'idea-pipeline.workflow.yaml');
  const topSource = fs.readFileSync(topFile, 'utf8');
  const errors = validateWorkflowYaml(topSource, {
    toolSets: new Set(),
    toolNames: new Set(),
    codeOps: new Set(),
    dynamicRefPrefixes: [],
    staticKeys: new Set(),
    namedWorkflows,
  }, path.basename(topFile));
  if (errors.length > 0) throw new Error(errors.join('\n'));
  loadWorkflow(topSource, { codeOps: {}, subworkflowRunner: noop });
}

if (typeof module !== 'undefined' && typeof require !== 'undefined' && require.main === module) {
  validateStageWorkflows();
  console.log('idea-pipeline: stage workflows valid');
}
