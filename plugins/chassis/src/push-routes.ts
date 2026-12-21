export const INBOX_PUSH = { method: "POST", path: "/v1/gmail/push" } as const;
export const WEBHOOK_PUSH = { method: "POST", path: "/v1/webhooks/incoming/:id" } as const;
export const LOOP_PUSH = { method: "POST", path: "/v1/loop-ingress/:id" } as const;
export const SLACK_PUSH = { method: "POST", path: "/slack/events" } as const;
export const SLACK_APP_PUSH = { method: "POST", path: "/slack/events/app/:target" } as const;
