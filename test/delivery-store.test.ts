import { test } from "node:test";
import { createMemoryDeliveryStore } from "../src/delivery/delivery-store.ts";
import {
  exerciseDeliveryExpiry,
  exerciseDeliveryExpiryRevive,
  exerciseDeliveryFail,
  exerciseDeliveryPosted,
  exerciseDeliveryStore,
} from "./delivery-store-contract.ts";

test("memory delivery store: idempotent enqueue, pending-by-type, ack, get", async () => {
  await exerciseDeliveryStore(createMemoryDeliveryStore());
});

test("memory delivery store: a delivery is found by the message it posted, with the app its destination named", async () => {
  await exerciseDeliveryPosted(createMemoryDeliveryStore());
});

test("memory delivery store: undelivered rows expire after the TTL instead of clogging the queue", async () => {
  await exerciseDeliveryExpiry((opts) => createMemoryDeliveryStore(opts));
});

test("memory delivery store: once-ever keys revive after a TTL drop instead of deadlocking", async () => {
  await exerciseDeliveryExpiryRevive((opts) => createMemoryDeliveryStore(opts));
});

test("memory delivery store: a permanently refused row fails once and never revives", async () => {
  await exerciseDeliveryFail((opts) => createMemoryDeliveryStore(opts));
});
