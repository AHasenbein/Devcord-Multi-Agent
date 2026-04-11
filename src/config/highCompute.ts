/**
 * When the user includes this phrase in a task or follow-up, the pipeline can use
 * OPENROUTER_MODEL_DEV_HIGH_COMPUTE and expanded codegen budgets (see devCodeLoop / taskPipeline).
 */
const HIGH_COMPUTE_PATTERN = /\bhigh[\s-]*compute\b/i;

export function detectHighComputeIntent(text: string): boolean {
  const t = text.trim();
  if (!t) {
    return false;
  }
  return HIGH_COMPUTE_PATTERN.test(t);
}
