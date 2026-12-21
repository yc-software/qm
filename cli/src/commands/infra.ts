import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32, deflateRawSync } from "node:zlib";
import { withAwsLease } from "../aws-lease.ts";
import { updateConfigStrings, type QmConfig } from "../config.ts";
import { CliError, ok, step } from "../log.ts";
import { awsObjectStoreBucket } from "../terraform.ts";
import { capture, sleep } from "../util.ts";
import { guardLambdaMicrovms } from "../backends/aws.ts";

interface ImageSummary {
  name: string;
  imageArn: string;
  state: string;
  latestActiveImageVersion?: string;
  latestFailedImageVersion?: string;
  tags?: Record<string, string>;
}

interface InfraWaitOptions {
  intervalMs?: number;
  timeoutMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

interface MicrovmSummary {
  microvmId: string;
  state: string;
}

interface ImageVersionSummary {
  imageVersion: string;
  state: string;
  status?: string;
  stateReason?: string;
}

interface ObjectVersion {
  Key: string;
  VersionId: string;
}

interface ImageOperation extends ImageSummary {
  imageVersion?: string;
}

const ecsDeleteTaskDefinitionsLimit = 10;
const s3DeleteObjectsLimit = 1000;

function awsCli(awsBin: string, region: string, args: string[]): string {
  return capture(awsBin, [...args, "--region", region, "--output", "json", "--no-cli-pager"]);
}

function awsJson<T>(awsBin: string, region: string, args: string[]): T {
  return JSON.parse(awsCli(awsBin, region, args)) as T;
}

async function poll<T>(
  options: InfraWaitOptions,
  timeoutMessage: string,
  attempt: () => T | undefined | Promise<T | undefined>,
): Promise<T> {
  const now = options.now ?? Date.now;
  const deadline = now() + (options.timeoutMs ?? 15 * 60_000);
  for (;;) {
    const result = await attempt();
    if (result !== undefined) return result;
    if (now() >= deadline) throw new CliError(timeoutMessage);
    await (options.sleep ?? sleep)(options.intervalMs ?? 10_000);
  }
}

function zipFiles(files: Array<{ name: string; body: Buffer }>): Buffer {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const file of files) {
    const name = Buffer.from(file.name);
    const compressed = deflateRawSync(file.body, { level: 9 });
    const checksum = crc32(file.body);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(0x21, 12);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(file.body.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, compressed);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(8, 10);
    entry.writeUInt16LE(0x21, 14);
    entry.writeUInt32LE(checksum, 16);
    entry.writeUInt32LE(compressed.length, 20);
    entry.writeUInt32LE(file.body.length, 24);
    entry.writeUInt16LE(name.length, 28);
    entry.writeUInt32LE(offset, 42);
    central.push(entry, name);
    offset += local.length + name.length + compressed.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

function asset(name: string): Buffer {
  const source = new URL(`../../templates/aws/microvm-agent/${name}`, import.meta.url);
  const packaged = new URL(`../../../templates/aws/microvm-agent/${name}`, import.meta.url);
  return readFileSync(existsSync(source) ? source : packaged);
}

export function microvmBuildArchive(): Buffer {
  return zipFiles([
    { name: "Dockerfile", body: asset("Dockerfile") },
    { name: "agent.mjs", body: asset("agent.mjs") },
  ]);
}

function findImage(awsBin: string, region: string, imageName: string): ImageSummary | undefined {
  return awsJson<{ items?: ImageSummary[] }>(awsBin, region, [
    "lambda-microvms",
    "list-microvm-images",
    "--name-filter",
    imageName,
  ]).items?.find((image) => image.name === imageName);
}

function configuredAws(
  config: QmConfig,
  operation: string,
): {
  aws: NonNullable<QmConfig["aws"]>;
  awsBin: string;
  imageName: string;
} {
  if (!config.aws || config.target !== "aws") throw new CliError(`${operation} is only available for target aws`);
  const imageName = config.env.core?.AWS_DEPLOY_IMAGE;
  if (!imageName) throw new CliError("env.core.AWS_DEPLOY_IMAGE is required");
  return { ...configuredAwsAccount(config, operation), imageName };
}

function configuredAwsAccount(
  config: QmConfig,
  operation: string,
): {
  aws: NonNullable<QmConfig["aws"]>;
  awsBin: string;
} {
  if (!config.aws || config.target !== "aws") throw new CliError(`${operation} is only available for target aws`);
  const awsBin = process.env.AWS_BIN ?? "aws";
  const account = capture(awsBin, [
    "sts",
    "get-caller-identity",
    "--query",
    "Account",
    "--output",
    "text",
    "--region",
    config.aws.region,
    "--no-cli-pager",
  ]).trim();
  if (account !== config.aws.accountId) {
    throw new CliError(`AWS account mismatch: config=${config.aws.accountId}, credentials=${account}`);
  }
  return { aws: config.aws, awsBin };
}

function taskDefinitionFamily(arn: string): string | undefined {
  const marker = ":task-definition/";
  const start = arn.indexOf(marker);
  if (start === -1) return undefined;
  return arn.slice(start + marker.length).replace(/:\d+$/, "");
}

function listTaskDefinitions(awsBin: string, region: string, family: string, status: "ACTIVE" | "INACTIVE"): string[] {
  const parsed = awsJson<{ taskDefinitionArns?: string[] }>(awsBin, region, [
    "ecs",
    "list-task-definitions",
    "--family-prefix",
    family,
    "--status",
    status,
  ]);
  return (parsed.taskDefinitionArns ?? []).filter((arn) => taskDefinitionFamily(arn) === family);
}

function assertTaskDefinitionOwnership(config: QmConfig, awsBin: string, arn: string): void {
  const parsed = awsJson<{ tags?: Array<{ key?: string; value?: string }> }>(awsBin, config.aws!.region, [
    "ecs",
    "list-tags-for-resource",
    "--resource-arn",
    arn,
  ]);
  const tags = Object.fromEntries(
    (parsed.tags ?? []).flatMap((tag) => (tag.key && tag.value ? [[tag.key, tag.value] as const] : [])),
  );
  if (tags["Deployment"] !== config.orgId || !["qm-cli", "terraform"].includes(tags["ManagedBy"] ?? "")) {
    throw new CliError(
      `refusing to delete task definition ${arn}: ownership tags do not match deployment ${config.orgId}`,
    );
  }
}

export async function deleteAwsTaskDefinitions(config: QmConfig): Promise<void> {
  const { aws, awsBin } = configuredAwsAccount(config, "infra delete-task-definitions");
  await withAwsLease(aws, async () => {
    for (const family of [...new Set(Object.values(aws.services).map((service) => service.ecsService))].sort()) {
      const active = listTaskDefinitions(awsBin, aws.region, family, "ACTIVE");
      const inactive = listTaskDefinitions(awsBin, aws.region, family, "INACTIVE");
      const revisions = [...new Set([...active, ...inactive])];
      for (const arn of revisions) assertTaskDefinitionOwnership(config, awsBin, arn);
      for (const arn of active) {
        awsCli(awsBin, aws.region, ["ecs", "deregister-task-definition", "--task-definition", arn]);
      }
      for (let index = 0; index < revisions.length; index += ecsDeleteTaskDefinitionsLimit) {
        const deleted = awsJson<{ failures?: Array<{ arn?: string; reason?: string; detail?: string }> }>(
          awsBin,
          aws.region,
          [
            "ecs",
            "delete-task-definitions",
            "--task-definitions",
            ...revisions.slice(index, index + ecsDeleteTaskDefinitionsLimit),
          ],
        );
        if (deleted.failures?.length) {
          throw new CliError(
            `failed to delete task definitions: ${deleted.failures.map((failure) => `${failure.arn ?? "unknown"} (${failure.reason ?? failure.detail ?? "unknown"})`).join(", ")}`,
          );
        }
      }
      ok(`deleted ${revisions.length} task definition revision${revisions.length === 1 ? "" : "s"} for ${family}`);
    }
  });
}

function imageTags(awsBin: string, region: string, imageArn: string): Record<string, string> {
  return (
    awsJson<{ Tags?: Record<string, string> }>(awsBin, region, ["lambda-microvms", "list-tags", "--resource", imageArn])
      .Tags ?? {}
  );
}

function assertImageIdentity(config: QmConfig, awsBin: string, image: ImageSummary): ImageSummary {
  const expectedName = config.env.core!.AWS_DEPLOY_IMAGE!;
  const expectedArn = `arn:aws:lambda:${config.aws!.region}:${config.aws!.accountId}:microvm-image:${expectedName}`;
  if (image.name !== expectedName) throw new CliError(`refusing to manage unexpected MicroVM image name ${image.name}`);
  if (image.imageArn !== expectedArn)
    throw new CliError(`refusing to manage unexpected MicroVM image ARN ${image.imageArn}`);
  const tags = imageTags(awsBin, config.aws!.region, image.imageArn);
  if (tags["ManagedBy"] !== "qm-cli" || tags["Deployment"] !== config.orgId) {
    throw new CliError(
      `refusing to manage MicroVM image ${image.name}: ownership tags do not match deployment ${config.orgId}`,
    );
  }
  return { ...image, tags };
}

async function settledImage(
  config: QmConfig,
  awsBin: string,
  imageName: string,
  options: InfraWaitOptions,
): Promise<ImageSummary | undefined> {
  const { image } = await poll(options, `timed out waiting for MicroVM image ${imageName}`, () => {
    const image = findImage(awsBin, config.aws!.region, imageName);
    return image && ["CREATING", "UPDATING", "DELETING"].includes(image.state) ? undefined : { image };
  });
  return image && image.state !== "DELETED" ? assertImageIdentity(config, awsBin, image) : undefined;
}

async function waitForImageVersion(
  awsBin: string,
  region: string,
  imageArn: string,
  imageVersion: string,
  options: InfraWaitOptions,
): Promise<void> {
  await poll(options, `timed out waiting for MicroVM image version ${imageVersion}`, () => {
    const version = awsJson<ImageVersionSummary>(awsBin, region, [
      "lambda-microvms",
      "get-microvm-image-version",
      "--image-identifier",
      imageArn,
      "--image-version",
      imageVersion,
    ]);
    if (version.imageVersion !== imageVersion) {
      throw new CliError(`MicroVM image version response changed from ${imageVersion} to ${version.imageVersion}`);
    }
    if (version.state === "SUCCESSFUL" && version.status === "ACTIVE") return true;
    if (version.state === "FAILED") {
      throw new CliError(
        `MicroVM image version ${imageVersion} failed${version.stateReason ? `: ${version.stateReason}` : ""}`,
      );
    }
    if (["DELETING", "DELETED", "DELETE_FAILED"].includes(version.state)) {
      throw new CliError(`MicroVM image version ${imageVersion} entered unexpected state ${version.state}`);
    }
    return undefined;
  });
}

function recordImagePin(
  configPath: string,
  image: ImageSummary,
  version: string,
  executionRoleArn: string,
): { imageArn: string; version: string } {
  const raw = readFileSync(configPath, "utf8");
  writeFileSync(
    configPath,
    updateConfigStrings(raw, ["env", "core"], {
      AWS_DEPLOY_IMAGE_VERSION: version,
      AWS_DEPLOY_EXEC_ROLE_ARN: executionRoleArn,
    }),
  );
  ok(`built ${image.imageArn} version ${version}`);
  ok("recorded AWS_DEPLOY_IMAGE_VERSION and AWS_DEPLOY_EXEC_ROLE_ARN in the QM deployment config");
  return { imageArn: image.imageArn, version };
}

export async function buildAwsMicrovmImage(
  config: QmConfig,
  configPath: string,
  options: InfraWaitOptions = {},
): Promise<{ imageArn: string; version: string }> {
  const configured = configuredAws(config, "infra build-image");
  return withAwsLease(configured.aws, () => buildAwsMicrovmImageLocked(config, configPath, options, configured)).catch(
    guardLambdaMicrovms,
  );
}

async function buildAwsMicrovmImageLocked(
  config: QmConfig,
  configPath: string,
  options: InfraWaitOptions,
  configured: ReturnType<typeof configuredAws>,
): Promise<{ imageArn: string; version: string }> {
  const { aws, awsBin, imageName } = configured;
  const archive = microvmBuildArchive();
  const digest = createHash("sha256").update(archive).digest("hex");
  const bucket = awsObjectStoreBucket(config);
  const key = `deployment/microvm-images/${digest}.zip`;
  const uri = `s3://${bucket}/${key}`;
  const buildRoleArn = `arn:aws:iam::${aws.accountId}:role/${aws.cluster}-microvm-build`;
  const defaultExecutionRoleArn = `arn:aws:iam::${aws.accountId}:role/${aws.cluster}-microvm-exec`;
  const executionRoleArn = config.env.core?.AWS_DEPLOY_EXEC_ROLE_ARN ?? defaultExecutionRoleArn;
  if (!new RegExp(`^arn:aws[a-z-]*:iam::${aws.accountId}:role/[A-Za-z0-9_+=,.@/-]+$`).test(executionRoleArn)) {
    throw new CliError("AWS_DEPLOY_EXEC_ROLE_ARN must name a role in the configured AWS account");
  }
  const baseImageArn = `arn:aws:lambda:${aws.region}:aws:microvm-image:al2023-1`;
  let existing = findImage(awsBin, aws.region, imageName);
  if (existing && existing.state !== "DELETED") existing = assertImageIdentity(config, awsBin, existing);
  if (existing && ["CREATING", "UPDATING"].includes(existing.state)) {
    step(`waiting for the in-progress ${imageName} image build before starting this build`);
  }
  if (existing && ["CREATING", "UPDATING", "DELETING"].includes(existing.state)) {
    existing = await settledImage(config, awsBin, imageName, options);
  }
  if (existing?.state === "DELETE_FAILED") throw new CliError(`MicroVM image ${imageName} is in state DELETE_FAILED`);
  if (existing?.state === "DELETED") existing = undefined;
  const work = mkdtempSync(join(tmpdir(), "qm-microvm-"));
  const archivePath = join(work, "image.zip");
  let operation: ImageOperation | undefined;
  try {
    writeFileSync(archivePath, archive);
    awsCli(awsBin, aws.region, ["s3api", "put-object", "--bucket", bucket, "--key", key, "--body", archivePath]);
    step(`uploaded ${uri}`);
    let retrying = false;
    operation = await poll(options, `timed out waiting to start MicroVM image build ${imageName}`, async () => {
      if (retrying) {
        step(`another ${imageName} image operation started; waiting for it before retrying this build`);
        existing = await settledImage(config, awsBin, imageName, options);
      }
      const identityArgs = existing
        ? ["--image-identifier", existing.imageArn]
        : ["--name", imageName, "--tags", JSON.stringify({ ManagedBy: "qm-cli", Deployment: config.orgId })];
      try {
        const started = awsJson<ImageOperation>(awsBin, aws.region, [
          "lambda-microvms",
          existing ? "update-microvm-image" : "create-microvm-image",
          ...identityArgs,
          "--code-artifact",
          `uri=${uri}`,
          "--base-image-arn",
          baseImageArn,
          "--build-role-arn",
          buildRoleArn,
          "--client-token",
          `${digest}-${randomUUID()}`,
        ]);
        step(`${existing ? "updating" : "creating"} ${imageName}`);
        return started;
      } catch (error) {
        if (!/ConflictException|conflict/i.test(error instanceof Error ? error.message : String(error))) throw error;
        retrying = true;
        return undefined;
      }
    });
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  if (!operation?.imageArn || !operation.imageVersion) {
    throw new CliError(`AWS did not return the MicroVM image ARN and version for ${imageName}`);
  }
  assertImageIdentity(config, awsBin, { ...operation, name: operation.name || imageName });
  await waitForImageVersion(awsBin, aws.region, operation.imageArn, operation.imageVersion, options);
  return recordImagePin(configPath, operation, operation.imageVersion, executionRoleArn);
}

function deleteMicrovmBuildArtifacts(config: QmConfig, awsBin: string): void {
  const aws = config.aws!;
  const bucket = awsObjectStoreBucket(config);
  const prefix = "deployment/microvm-images/";
  const raw = awsCli(awsBin, aws.region, ["s3api", "list-object-versions", "--bucket", bucket, "--prefix", prefix]);
  const parsed = (raw.trim() ? JSON.parse(raw) : {}) as { Versions?: ObjectVersion[]; DeleteMarkers?: ObjectVersion[] };
  const objects = [...(parsed.Versions ?? []), ...(parsed.DeleteMarkers ?? [])]
    .filter((object) => object.Key.startsWith(prefix))
    .map((object) => ({ Key: object.Key, VersionId: object.VersionId }));
  for (let index = 0; index < objects.length; index += s3DeleteObjectsLimit) {
    const deleted = awsJson<{ Errors?: Array<{ Key?: string; VersionId?: string; Code?: string }> }>(
      awsBin,
      aws.region,
      [
        "s3api",
        "delete-objects",
        "--bucket",
        bucket,
        "--delete",
        JSON.stringify({ Objects: objects.slice(index, index + s3DeleteObjectsLimit), Quiet: true }),
      ],
    );
    if (deleted.Errors?.length) {
      throw new CliError(
        `failed to delete MicroVM build artifacts: ${deleted.Errors.map((error) => `${error.Key ?? "unknown"}@${error.VersionId ?? "unknown"} (${error.Code ?? "unknown"})`).join(", ")}`,
      );
    }
  }
  ok(`deleted ${objects.length} MicroVM build artifact version${objects.length === 1 ? "" : "s"}`);
}

export async function deleteAwsMicrovmImage(config: QmConfig, options: InfraWaitOptions = {}): Promise<void> {
  const configured = configuredAws(config, "infra delete-image");
  return withAwsLease(configured.aws, () => deleteAwsMicrovmImageLocked(config, options, configured)).catch(
    guardLambdaMicrovms,
  );
}

async function deleteAwsMicrovmImageLocked(
  config: QmConfig,
  options: InfraWaitOptions,
  configured: ReturnType<typeof configuredAws>,
): Promise<void> {
  const { aws, awsBin, imageName } = configured;
  const expectedArn = `arn:aws:lambda:${aws.region}:${aws.accountId}:microvm-image:${imageName}`;
  const image = findImage(awsBin, aws.region, imageName);
  if (!image || image.state === "DELETED") {
    ok(`MicroVM image ${imageName} is already deleted`);
    deleteMicrovmBuildArtifacts(config, awsBin);
    return;
  }
  assertImageIdentity(config, awsBin, image);
  if (["CREATING", "UPDATING", "DELETING"].includes(image.state)) {
    step(`waiting for ${imageName} to leave state ${image.state}`);
    if (!(await settledImage(config, awsBin, imageName, options))) {
      ok(`MicroVM image ${imageName} is deleted`);
      deleteMicrovmBuildArtifacts(config, awsBin);
      return;
    }
  }

  await poll(options, `timed out terminating MicroVMs for image ${imageName}`, () => {
    const active = (
      awsJson<{ items?: MicrovmSummary[] }>(awsBin, aws.region, [
        "lambda-microvms",
        "list-microvms",
        "--image-identifier",
        expectedArn,
      ]).items ?? []
    ).filter((microvm) => microvm.state !== "TERMINATED");
    for (const microvm of active) {
      if (microvm.state === "TERMINATING") continue;
      awsCli(awsBin, aws.region, ["lambda-microvms", "terminate-microvm", "--microvm-identifier", microvm.microvmId]);
      step(`terminating MicroVM ${microvm.microvmId}`);
    }
    return active.length === 0 ? true : undefined;
  });

  awsCli(awsBin, aws.region, ["lambda-microvms", "delete-microvm-image", "--image-identifier", expectedArn]);
  step(`deleting MicroVM image ${imageName}`);
  await poll(options, `timed out deleting MicroVM image ${imageName}`, () => {
    const image = findImage(awsBin, aws.region, imageName);
    if (image?.state === "DELETE_FAILED") throw new CliError(`MicroVM image ${imageName} failed to delete`);
    return !image || image.state === "DELETED" ? true : undefined;
  });
  ok(`deleted MicroVM image ${imageName}`);
  deleteMicrovmBuildArtifacts(config, awsBin);
}
