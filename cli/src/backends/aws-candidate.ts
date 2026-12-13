import { awsText } from "../aws-lease.ts";
import type { AwsConfig } from "../config.ts";
import { CliError, errMessage, step } from "../log.ts";
import { capture } from "../util.ts";

export interface PausedCandidate {
  deploymentArn: string;
  hookId: string;
}

export function pausedCandidate(aws: AwsConfig, deploymentArn: string): PausedCandidate | undefined {
  const raw = capture(process.env.AWS_BIN ?? "aws", [
    "ecs",
    "describe-service-deployments",
    "--service-deployment-arns",
    deploymentArn,
    "--region",
    aws.region,
    "--output",
    "json",
  ]);
  const described = JSON.parse(raw.trim() || "{}") as {
    serviceDeployments?: Array<{
      lifecycleHookDetails?: Array<{ hookId?: string; targetType?: string; status?: string }>;
    }>;
  };
  const hookId = described.serviceDeployments?.[0]?.lifecycleHookDetails?.find(
    (hook) => hook.targetType === "PAUSE" && hook.status === "AWAITING_ACTION",
  )?.hookId;
  return hookId ? { deploymentArn, hookId } : undefined;
}

export async function releasePausedCandidate(
  aws: AwsConfig,
  workload: string,
  paused: PausedCandidate,
  probe?: () => Promise<void>,
): Promise<void> {
  const decide = (action: "CONTINUE" | "ROLLBACK"): void =>
    void awsText(aws, [
      "ecs",
      "continue-service-deployment",
      "--service-deployment-arn",
      paused.deploymentArn,
      "--hook-id",
      paused.hookId,
      "--action",
      action,
    ]);
  if (probe) {
    step(`${workload}: probing the candidate before it takes traffic`);
    try {
      await probe();
    } catch (error) {
      let rollback = "rolled back before any traffic shifted";
      try {
        decide("ROLLBACK");
      } catch (rollbackError) {
        rollback = `requesting its rollback also failed (${errMessage(rollbackError)}); ECS rolls it back when the pause times out`;
      }
      throw new CliError(`${workload}: candidate probe failed, ${rollback}: ${errMessage(error)}`);
    }
  }
  decide("CONTINUE");
  step(`${workload}: candidate released to production traffic`);
}
