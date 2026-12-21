export const AUTOMATION_SESSION_SURFACES = new Set(["cron", "webhook", "loop"]);
export const UNLISTED_SESSION_SURFACES = new Set([...AUTOMATION_SESSION_SURFACES, "swarm"]);
