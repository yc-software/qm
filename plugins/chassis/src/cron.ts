export function nextIntervalSlot(
  schedule: { firstFireAt?: number; everyMs?: number; until?: number },
  firedAt: number,
): number | undefined {
  const { firstFireAt, everyMs, until } = schedule;
  if (everyMs === undefined) return undefined;
  if (until === undefined) return firedAt + everyMs;
  const start = firstFireAt ?? firedAt;
  const next = start + (Math.floor((firedAt - start) / everyMs) + 1) * everyMs;
  return next <= until ? next : undefined;
}

export function canReconfigureCron(cron: { watchKey?: string }): boolean {
  return cron.watchKey === undefined;
}
