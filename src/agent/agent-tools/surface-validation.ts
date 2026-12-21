export const missingSurfaceField = (action: string, field: string) => ({ action, error: `missing_${field}` });
export const postAddressError = { action: "post", error: "post_cannot_address" };
export const reachTargetError = { action: "reach", error: "reach_target" };
export const rejectedBeforeSend = [
  postAddressError,
  reachTargetError,
  ...["post", "reach", "edit"].map((action) => missingSurfaceField(action, "text")),
  ...["edit", "delete"].map((action) => missingSurfaceField(action, "ref")),
];
