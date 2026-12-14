export const THINKING_STEP = "Thinking it through";

export function stepTitle(step: string): string {
  const second = step.charAt(1);
  return second && second === second.toLowerCase() ? step.charAt(0).toUpperCase() + step.slice(1) : step;
}
