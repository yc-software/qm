import { packager } from "@electron/packager";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";
import { copyFile, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { instanceUrl } from "./url.mjs";

const directory = path.dirname(fileURLToPath(import.meta.url));
const output = path.join(directory, "dist");
const mac = process.platform === "darwin";
const release = process.argv.includes("--release");
const identity = process.env.QM_MAC_SIGN_IDENTITY;
const workspace = process.env.QM_DESKTOP_WORKSPACE_URL && instanceUrl(process.env.QM_DESKTOP_WORKSPACE_URL);
const feed = process.env.QM_DESKTOP_FEED_URL;
const execFile = promisify(execFileCallback);
if (release && (process.platform !== "darwin" || process.arch !== "arm64" || !identity)) {
  throw new Error("Mac releases require Apple Silicon macOS, QM_MAC_SIGN_IDENTITY and a signed-in Xcode account.");
}
const { version } = JSON.parse(await readFile(path.join(directory, "package.json"), "utf8"));
if (mac)
  execFileSync("cargo", ["build", "--release", "--manifest-path", path.join(directory, "desk/Cargo.toml")], {
    stdio: "inherit",
  });
const apps = await packager({
  dir: directory,
  name: "QM",
  appBundleId: "com.qm.desktop",
  protocols: [{ name: "QM", schemes: ["qm-desktop"] }],
  extendInfo: {
    NSMicrophoneUsageDescription:
      "QM uses the microphone for dictation, talking with QM, and transcribing meetings you record.",
    NSAudioCaptureUsageDescription:
      "QM captures your computer's audio to transcribe the other people in meetings you record.",
  },
  icon: path.join(directory, "assets/qm"),
  out: output,
  overwrite: true,
  asar: true,
  ignore: /^\/(dist|test|desk(\/|$)|installer(\/|$)|README\.md|package\.mjs)/,
  ...(workspace
    ? {
        afterCopy: [
          ({ buildPath }) => writeFile(path.join(buildPath, "workspace.json"), JSON.stringify({ url: workspace })),
        ],
      }
    : {}),
  ...(mac ? { extraResource: [path.join(directory, "desk/target/release/desk")] } : {}),
  ...(mac && identity ? { osxSign: { identity } } : {}),
});
for (const app of apps) console.log(app);

const plist = async (file, data) => {
  await writeFile(file, JSON.stringify(data));
  await execFile("plutil", ["-convert", "xml1", file]);
};

async function buildInstaller() {
  const bundle = path.join(output, "installer", "Install QM.app");
  await rm(path.join(output, "installer"), { recursive: true, force: true });
  await mkdir(path.join(bundle, "Contents", "MacOS"), { recursive: true });
  await mkdir(path.join(bundle, "Contents", "Resources"), { recursive: true });
  await execFile("swiftc", [
    "-parse-as-library",
    "-O",
    "-target",
    `${process.arch === "arm64" ? "arm64" : "x86_64"}-apple-macos13`,
    "-o",
    path.join(bundle, "Contents", "MacOS", "Install QM"),
    path.join(directory, "installer", "InstallQM.swift"),
  ]);
  await copyFile(path.join(directory, "assets", "qm.icns"), path.join(bundle, "Contents", "Resources", "qm.icns"));
  await plist(path.join(bundle, "Contents", "Info.plist"), {
    CFBundleIdentifier: "com.qm.desktop.installer",
    CFBundleName: "Install QM",
    CFBundleDisplayName: "Install QM",
    CFBundleExecutable: "Install QM",
    CFBundleIconFile: "qm",
    CFBundlePackageType: "APPL",
    CFBundleShortVersionString: version,
    CFBundleVersion: version,
    LSMinimumSystemVersion: "13.0",
    NSPrincipalClass: "NSApplication",
    NSHighResolutionCapable: true,
    ...(feed ? { QMReleaseFeed: feed } : {}),
  });
  await execFile("codesign", [
    "--force",
    ...(identity ? ["--options", "runtime", "--timestamp", "--sign", identity] : ["--sign", "-"]),
    bundle,
  ]);
  return bundle;
}

async function teamOf(app) {
  const signature = await execFile("codesign", ["-dv", "--verbose=4", app]);
  const team = signature.stderr
    .split("\n")
    .find((line) => line.startsWith("TeamIdentifier="))
    ?.split("=")[1];
  if (!team) throw new Error(`${app} has no team identifier`);
  return team;
}

async function notarize(app, bundleId) {
  const name = path.basename(app, ".app");
  const work = path.join(output, `notarize-${bundleId}`);
  const archive = path.join(work, `${name}.xcarchive`);
  const team = await teamOf(app);
  await rm(work, { recursive: true, force: true });
  await mkdir(path.join(archive, "Products", "Applications"), { recursive: true });
  await execFile("ditto", [app, path.join(archive, "Products", "Applications", `${name}.app`)]);
  await plist(path.join(archive, "Info.plist"), {
    ArchiveVersion: 2,
    Name: name,
    SchemeName: name,
    ApplicationProperties: {
      ApplicationPath: `Applications/${name}.app`,
      CFBundleIdentifier: bundleId,
      CFBundleShortVersionString: version,
      CFBundleVersion: version,
      SigningIdentity: identity,
      Team: team,
      Architectures: [process.arch],
    },
  });
  const options = path.join(work, "export.plist");
  await plist(options, {
    method: "developer-id",
    destination: "upload",
    signingStyle: "manual",
    signingCertificate: identity,
    teamID: team,
  });
  await execFile("xcodebuild", [
    "-exportArchive",
    "-archivePath",
    archive,
    "-exportOptionsPlist",
    options,
    "-exportPath",
    path.join(work, "submission"),
  ]);
  console.log(`Uploaded ${name} to Apple; waiting for notarization`);
  const notarized = path.join(work, "notarized");
  for (let attempt = 0; ; attempt++) {
    try {
      await execFile("xcodebuild", ["-exportNotarizedApp", "-archivePath", archive, "-exportPath", notarized]);
      break;
    } catch (error) {
      if (attempt >= 20 || !`${error.stdout} ${error.stderr}`.includes("is processing and not ready")) throw error;
      await new Promise((resolve) => setTimeout(resolve, 30_000));
    }
  }
  const signed = path.join(notarized, `${name}.app`);
  await execFile("codesign", ["--verify", "--deep", "--strict", signed]);
  await execFile("xcrun", ["stapler", "validate", signed]);
  await execFile("spctl", ["--assess", "--type", "execute", signed]);
  return signed;
}

async function diskImage(installer) {
  const file = path.join(output, "Install-QM.dmg");
  const root = path.join(output, "dmg");
  await rm(file, { force: true });
  await rm(root, { recursive: true, force: true });
  await mkdir(root);
  await execFile("ditto", [installer, path.join(root, "Install QM.app")]);
  await execFile("hdiutil", [
    "create",
    "-volname",
    "Install QM",
    "-srcfolder",
    root,
    "-fs",
    "HFS+",
    "-format",
    "UDZO",
    "-ov",
    file,
  ]);
  if (identity) await execFile("codesign", ["--sign", identity, "--timestamp", file]);
  return file;
}

async function digest(file) {
  const bytes = await readFile(file);
  return { sha256: createHash("sha256").update(bytes).digest("hex"), size: bytes.length };
}

if (mac) {
  const installer = await buildInstaller();
  const app = path.join(apps[0], "QM.app");
  const signedApp = release ? await notarize(app, "com.qm.desktop") : app;
  const signedInstaller = release ? await notarize(installer, "com.qm.desktop.installer") : installer;
  const dmg = await diskImage(signedInstaller);
  console.log(dmg);
  if (release) {
    const filename = `QM-mac-${process.arch}.zip`;
    await execFile("ditto", ["-c", "-k", "--sequesterRsrc", "--keepParent", signedApp, path.join(output, filename)]);
    const zip = await digest(path.join(output, filename));
    const image = await digest(dmg);
    await writeFile(
      path.join(output, "SHA256SUMS.txt"),
      `${zip.sha256}  ${filename}\n${image.sha256}  ${path.basename(dmg)}\n`,
    );
    const download = `https://github.com/yc-software/qm/releases/download/desktop-v${version}`;
    await writeFile(
      path.join(output, "RELEASES.json"),
      JSON.stringify(
        {
          currentRelease: version,
          releases: [
            {
              version,
              updateTo: {
                version,
                name: `QM ${version}`,
                pub_date: new Date().toISOString(),
                url: `${download}/${filename}`,
                ...zip,
              },
            },
          ],
          installer: { url: `${download}/${path.basename(dmg)}`, ...image },
        },
        null,
        2,
      ) + "\n",
    );
    console.log(`Verified release files: ${output}`);
  }
}
