export const MCP_READS = ["files", "skills", "memory", "conversations", "cronRuns", "appSource"] as const;
export type McpRead = (typeof MCP_READS)[number];
