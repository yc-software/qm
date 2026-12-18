import { z } from "./node_modules/zod/index.js";
import { screenshotPoint } from "./screenshot-point.mjs";

z.config({ jitless: true });

export const grid = 1000;
const coordinate = z
  .int()
  .min(0)
  .max(grid - 1);
const point = { x: coordinate, y: coordinate };
const directions = ["up", "down", "left", "right"];
const inputs = {
  click: z.strictObject(point),
  scroll: z.strictObject({ ...point, direction: z.enum(directions) }),
  type_text: z.strictObject({
    text: z
      .string()
      .min(1)
      .refine((text) => !Array.from(text).some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)),
  }),
  press_key: z.strictObject({ key: z.enum(["tab", "return", "escape", "delete", ...directions]) }),
};

export const tools = Object.entries(inputs).map(([name, schema]) => ({
  type: "function",
  name,
  parameters: z.toJSONSchema(schema, { target: "openapi-3.0" }),
}));

export function actionFor(name, args) {
  if (typeof name !== "string" || !Object.hasOwn(inputs, name)) throw new Error("Unknown action");
  return { type: name, ...inputs[name].parse(args) };
}

export function deskAction({ type, x, y, ...args }, observation) {
  if (type === "type_text" || type === "press_key") return { type, ...args };
  const point = screenshotPoint(observation)({ width: grid, height: grid })(x, y);
  const { frame } = observation;
  if (!(point.x >= 0 && point.y >= 0 && point.x < frame.w && point.y < frame.h))
    throw new Error("Target outside the selected window");
  const target = { point };
  if (type === "click") return { type, target };
  const extent = args.direction === "up" || args.direction === "down" ? frame.h : frame.w;
  return { type, target, direction: args.direction, amount: { pixels: Math.floor(extent * 0.85) } };
}
