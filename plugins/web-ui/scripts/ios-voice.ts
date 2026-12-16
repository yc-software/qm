import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build, type Rollup } from "vite";

export const IOS_VOICE_BUNDLE = fileURLToPath(new URL("../../../ios/QM/Resources/voice.js", import.meta.url));

export async function iosVoiceBundle(): Promise<string> {
  const [output] = (await build({
    configFile: false,
    logLevel: "silent",
    build: {
      write: false,
      target: "safari18",
      lib: {
        entry: fileURLToPath(new URL("../src/voice/native.ts", import.meta.url)),
        formats: ["iife"],
        name: "voiceBundle",
      },
    },
  })) as Rollup.RollupOutput[];
  return output!.output[0].code;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const code = await iosVoiceBundle();
  if (process.argv.includes("--check")) {
    if ((await readFile(IOS_VOICE_BUNDLE, "utf8")) !== code) throw new Error(`${IOS_VOICE_BUNDLE} is stale`);
  } else await writeFile(IOS_VOICE_BUNDLE, code);
}
