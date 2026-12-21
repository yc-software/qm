export const INBOX_PUSH = {
  method: "POST",
  path: "/v1/gmail/push",
  passthrough: { headers: ["authorization", "content-type"], forwardSearch: false },
} as const;
