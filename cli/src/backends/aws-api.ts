import { CliError } from "../log.ts";
import { type AwsConfig, type QmConfig } from "../config.ts";
import { serviceHost } from "../services.ts";
import { capture } from "../util.ts";

export function requireAws(config: QmConfig): AwsConfig {
  if (!config.aws) throw new CliError('target "aws" requires an aws block');
  return config.aws;
}

export function deployedAwsServices(aws: AwsConfig): string[] {
  return Object.keys(aws.services).filter((name) => serviceHost(name) === name);
}

export function awsArgs(aws: AwsConfig, args: string[]): string[] {
  return [...args, "--region", aws.region];
}

export function awsJson<T>(aws: AwsConfig, args: string[]): T {
  const raw = capture(process.env.AWS_BIN ?? "aws", awsArgs(aws, [...args, "--output", "json"]));
  if (!raw.trim()) return {} as T;
  return JSON.parse(raw) as T;
}

export const ECS_SERVICE_BATCH_SIZE = 10;

export const CORE_PUBLIC_PORT_NAME = "core-public";

export function chunks<T>(values: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < values.length; i += size) out.push(values.slice(i, i + size));
  return out;
}

interface TargetHealthDescription {
  Target?: { Id?: string };
  TargetHealth?: { State?: string; Reason?: string };
}

export function targetHealth(aws: AwsConfig, targetGroupArn: string): TargetHealthDescription[] {
  return (
    awsJson<{ TargetHealthDescriptions?: TargetHealthDescription[] }>(aws, [
      "elbv2",
      "describe-target-health",
      "--target-group-arn",
      targetGroupArn,
    ]).TargetHealthDescriptions ?? []
  );
}
