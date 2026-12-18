export function canReconfigureCron(cron: { watchKey?: string }): boolean {
  return cron.watchKey === undefined;
}
