export const THINKING_STEP = "Thinking it through";

export function stillWorking(step: string): string {
  const second = step.charAt(1);
  const lower = second && second === second.toLowerCase() ? step.charAt(0).toLowerCase() + step.slice(1) : step;
  return `Still working: ${lower}`;
}
