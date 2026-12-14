export const THINKING_STEP = "Thinking it through";

export function stepTitle(step: string): string {
  return step.charAt(0).toUpperCase() + step.slice(1);
}
