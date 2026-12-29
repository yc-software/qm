import { createPostgresMapFactory } from "../src/persistence/durable-map.ts";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required");
export const databaseUrl = url;
const maps = createPostgresMapFactory(databaseUrl);
export const smokeMap = <T>(name: string) => maps.map<T>(`smoke_${name}_${Date.now()}`);
