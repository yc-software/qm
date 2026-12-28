import type { MemoryService } from "../../src/memory/memory-service.ts";

export const memoryStub = (overrides: Partial<MemoryService> = {}): MemoryService => ({
  recall: async () => [],
  capture: async () => 0,
  query: async () => [],
  read: async () => "",
  ...overrides,
});
