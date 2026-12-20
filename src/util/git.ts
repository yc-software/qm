export const isCommit = (head: unknown): head is string =>
  typeof head === "string" &&
  (head.length === 40 || head.length === 64) &&
  [...head].every((c) => "0123456789abcdef".includes(c));
