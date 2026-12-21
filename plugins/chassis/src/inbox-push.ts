export const APP_PUSH = {
  method: "POST",
  path: "/v1/composio/push",
  passthrough: {
    headers: ["content-type", "webhook-id", "webhook-timestamp", "webhook-signature"],
    forwardSearch: false,
  },
} as const;

export const INBOX_PUSH = {
  method: "POST",
  path: "/v1/gmail/push",
  passthrough: { headers: ["authorization", "content-type"], forwardSearch: false },
} as const;
