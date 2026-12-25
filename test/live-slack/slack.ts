import { createHmac } from "node:crypto";
import { WebClient } from "@slack/web-api";
import { trimTrailingSlashes } from "../../src/util/text.ts";
import { sleep } from "../../src/util/async.ts";

export interface SlackMessage {
  ts: string;
  user?: string;
  bot_id?: string;
  text?: string;
  thread_ts?: string;
  files?: Array<{ id?: string; name?: string; title?: string }>;
  subtype?: string;
  blocks?: Array<Record<string, unknown>>;
  reactions?: Array<{ name: string; users: string[] }>;
}

function apiUrlOf(raw: string): string {
  const trimmed = trimTrailingSlashes(raw);
  return trimmed.endsWith("/api") ? `${trimmed}/` : `${trimmed}/api/`;
}

export class SlackClient {
  private readonly web: WebClient;

  constructor(token: string, apiUrl = process.env.SLACK_API_URL) {
    this.web = new WebClient(token, {
      ...(apiUrl ? { slackApiUrl: apiUrlOf(apiUrl) } : {}),
      timeout: 30_000,
      retryConfig: { retries: 0 },
      rejectRateLimitedCalls: true,
    });
  }

  async authTest(): Promise<{ userId: string; user: string; teamId: string; url: string }> {
    const r = await this.web.auth.test();
    return { userId: r.user_id as string, user: r.user as string, teamId: r.team_id as string, url: r.url as string };
  }

  async createChannel(name: string): Promise<string> {
    const r = await this.web.conversations.create({ name });
    return r.channel?.id as string;
  }

  async invite(channel: string, users: string): Promise<void> {
    await this.web.conversations.invite({ channel, users }).catch((err: Error) => {
      if (!err.message.includes("already_in_channel")) throw err;
    });
  }

  async archive(channel: string): Promise<void> {
    await this.web.conversations.archive({ channel }).catch(() => {});
  }

  async openDm(userId: string): Promise<string> {
    const r = await this.web.conversations.open({ users: userId });
    return r.channel?.id as string;
  }

  async post(channel: string, text: string, threadTs?: string): Promise<string> {
    const r = await this.web.chat.postMessage({ channel, text, ...(threadTs ? { thread_ts: threadTs } : {}) });
    return r.ts as string;
  }

  async uploadFile(
    channel: string,
    file: { filename: string; bytes: Uint8Array; title?: string; initialComment?: string; threadTs?: string },
  ): Promise<string> {
    const base = {
      channel_id: channel,
      filename: file.filename,
      file: Buffer.from(file.bytes),
      ...(file.title ? { title: file.title } : {}),
      ...(file.initialComment ? { initial_comment: file.initialComment } : {}),
    };
    const uploaded = (await this.web.filesUploadV2(file.threadTs ? { ...base, thread_ts: file.threadTs } : base)) as {
      files?: Array<{ files?: Array<{ id?: string }> }>;
    };
    const fileId = uploaded.files?.[0]?.files?.[0]?.id;
    if (!fileId) throw new Error("filesUploadV2 returned no uploaded file id");
    for (let i = 0; i < 10; i++) {
      const msgs = file.threadTs ? await this.replies(channel, file.threadTs) : await this.history(channel);
      const shared = msgs.find((m) => (m.files ?? []).some((f) => f.id === fileId));
      if (shared) return shared.ts;
      await sleep(1500);
    }
    throw new Error(`uploaded file ${fileId} never appeared as a message in ${channel}`);
  }

  async getPermalink(channel: string, messageTs: string): Promise<string | undefined> {
    const r = await this.web.chat.getPermalink({ channel, message_ts: messageTs }).catch(() => null);
    return r?.permalink;
  }

  async replies(channel: string, ts: string): Promise<SlackMessage[]> {
    const r = await this.web.conversations.replies({ channel, ts, limit: 200 });
    return (r.messages ?? []) as unknown as SlackMessage[];
  }

  async history(channel: string, oldest?: string): Promise<SlackMessage[]> {
    const r = await this.web.conversations.history({ channel, limit: 200, ...(oldest ? { oldest } : {}) });
    return ((r.messages ?? []) as unknown as SlackMessage[]).reverse();
  }
}

export function actorTokens(): Map<string, string> {
  const parsed = JSON.parse(process.env.LIVE_E2E_ACTOR_TOKENS || "{}") as Record<string, string>;
  return new Map(Object.entries(parsed).map(([name, token]) => [name.toLowerCase(), token]));
}

export function slackSignatureHeaders(secret: string, body: string): Record<string, string> {
  const ts = String(Math.floor(Date.now() / 1000));
  const signature = `v0=${createHmac("sha256", secret).update(`v0:${ts}:${body}`).digest("hex")}`;
  return { "X-Slack-Request-Timestamp": ts, "X-Slack-Signature": signature };
}

export function slackEventsUrl(): string {
  return (
    process.env.SLACK_EVENTS_TARGET_URL ?? `http://127.0.0.1:${process.env.SLACK_EVENTS_PORT ?? "8182"}/slack/events`
  );
}

export function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is required`);
  return v;
}
