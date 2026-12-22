import { z } from "zod";

export const decimalIdSchema = z.string().refine((id) => {
  for (const digit of id) if (digit < "0" || digit > "9") return false;
  return id.length > 0;
});
