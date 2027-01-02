import { app } from "electron";
import { readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

import models from "./meeting-models.json" with { type: "json" };

export const providerLabels = models.labels;

export let automatic = false;
export let local = true;
export let prompting = true;
const writes = [];
const settingsPath = () => path.join(app.getPath("userData"), "meetings.json");
const valid = (choice) => typeof choice === "string" && Object.hasOwn(providerLabels, choice);

export function providerProblem(choice, openaiAvailable) {
  if (!valid(choice)) return "Invalid transcription provider.";
  if (choice === "openai" && !openaiAvailable) return models.unavailable;
  return undefined;
}

export async function loadSettings(stillCurrent) {
  await Promise.allSettled(writes);
  let saved;
  try {
    saved = JSON.parse(await readFile(settingsPath(), "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") console.error("QM could not read meeting settings", error);
  }
  if (!stillCurrent()) return;
  automatic = saved?.automatic === true;
  local = saved?.local !== false;
  prompting = saved?.prompting !== false;
}

export async function saveSettings(change) {
  const previous = writes.at(-1) ?? Promise.resolve();
  const write = previous
    .catch(() => {})
    .then(async () => {
      const next = { automatic, local, prompting, ...change() };
      const file = settingsPath();
      await writeFile(`${file}.tmp`, JSON.stringify(next));
      await rename(`${file}.tmp`, file);
      ({ automatic, local, prompting } = next);
    });
  writes.push(write);
  try {
    await write;
  } finally {
    writes.shift();
  }
}

export async function afterSettingsSaved(run) {
  while (writes.length) await Promise.all(writes);
  return run();
}
