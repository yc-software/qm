import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build, type Plugin, type Rollup } from "vite";
import { EMOJI_TABLE } from "../src/emoji-table.ts";

export const IOS_BUNDLES = {
  voice: {
    path: fileURLToPath(new URL("../../../ios/QM/Resources/voice.js", import.meta.url)),
    entry: fileURLToPath(new URL("../src/voice/native.ts", import.meta.url)),
  },
  transcript: {
    path: fileURLToPath(new URL("../../../ios/QM/Resources/transcript.js", import.meta.url)),
    entry: fileURLToPath(new URL("../src/native-transcript.ts", import.meta.url)),
  },
};

const emojiTable: Plugin = {
  name: "ios-emoji-table",
  enforce: "pre",
  load: (id) => (id.endsWith("/emoji-table.ts") ? `export const EMOJI_TABLE = ${JSON.stringify(EMOJI_TABLE)};` : null),
};

export async function iosBundle(name: keyof typeof IOS_BUNDLES): Promise<string> {
  const [output] = (await build({
    configFile: false,
    logLevel: "silent",
    plugins: [emojiTable],
    build: {
      write: false,
      target: "safari18",
      rollupOptions: { treeshake: { moduleSideEffects: false } },
      lib: {
        entry: IOS_BUNDLES[name].entry,
        formats: ["iife"],
        name: `${name}Bundle`,
      },
    },
  })) as Rollup.RollupOutput[];
  return output!.output[0].code;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  for (const name of Object.keys(IOS_BUNDLES) as Array<keyof typeof IOS_BUNDLES>) {
    const code = await iosBundle(name);
    const { path } = IOS_BUNDLES[name];
    if (!process.argv.includes("--check")) await writeFile(path, code);
    else if ((await readFile(path, "utf8")) !== code) throw new Error(`${path} is stale`);
  }
}
