import { randomUUID } from "node:crypto";
import { Worker } from "node:worker_threads";
import { S3Client } from "@aws-sdk/client-s3";
import { createS3SnapshotStore, type HomeSnapshotStore } from "../../src/sandbox/home-snapshot.ts";

let endpoint: Promise<string> | undefined;
export function snapshotClient(): S3Client {
  endpoint ??= new Promise<string>((resolve, reject) => {
    const worker = new Worker(new URL("./snapshot-server.ts", import.meta.url), { execArgv: [] });
    worker.once("error", reject);
    worker.once("message", (url: string) => {
      worker.unref();
      resolve(url);
    });
  });
  return new S3Client({
    endpoint: async () => ({ url: new URL(await endpoint!) }),
    forcePathStyle: true,
    requestChecksumCalculation: "WHEN_REQUIRED",
    region: "us-east-1",
    credentials: { accessKeyId: "test", secretAccessKey: "test" },
  });
}

export function testSnapshotStore(): HomeSnapshotStore {
  return createS3SnapshotStore({ bucket: "test", prefix: randomUUID(), s3: snapshotClient() });
}

export function instrumentedSnapshotStore() {
  const inner = testSnapshotStore();
  let puts = 0;
  let readsFail = false;
  let writesFail = false;
  const outage = (): Error => new Error("simulated S3 outage");
  const store: HomeSnapshotStore = {
    open: async (scope, signal) => {
      if (readsFail) throw outage();
      return inner.open(scope, signal);
    },
    createUpload: async (scope, signal) => {
      if (writesFail) throw outage();
      const upload = await inner.createUpload(scope, signal);
      return {
        ...upload,
        complete: async (tags, abortSignal) => {
          if (writesFail) throw outage();
          puts++;
          await upload.complete(tags, abortSignal);
        },
      };
    },
  };
  return {
    store,
    puts: () => puts,
    failReads: (on: boolean) => {
      readsFail = on;
    },
    failWrites: (on: boolean) => {
      writesFail = on;
    },
  };
}
