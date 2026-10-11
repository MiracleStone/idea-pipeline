export type PromptStage = 'author' | 'elevate' | 'dispatch' | 'refine';

export function promptOverride(stage: PromptStage): string | undefined {
  const raw = process.env.NOMI_IDEA_PIPELINE_PROMPT_OVERRIDES;
  if (!raw) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`NOMI_IDEA_PIPELINE_PROMPT_OVERRIDES must be JSON: ${(error as Error).message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const value = (parsed as Record<string, unknown>)[stage];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new Error(`prompt override "${stage}" must be a string`);
  return value.trim() || undefined;
}
