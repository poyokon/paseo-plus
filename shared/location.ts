import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const locationPath = z.string().trim().min(1).refine(
  (value) => !/[\0\r\n]/.test(value),
  "目录路径须在一行内。",
);

const location = z.object({
  root: z.string().nullable(),
  defaultRoot: z.string(),
});

export const readLocation = defineRpc({
  name: "location.read",
  input: z.object({}),
  output: location,
});

export const writeLocation = defineRpc({
  name: "location.write",
  input: z.object({ root: locationPath.nullable() }),
  output: location.extend({ changed: z.boolean() }),
});
