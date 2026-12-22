import { z } from "zod";

export const decimalIdSchema = z.string().regex(/^\d+$/);
