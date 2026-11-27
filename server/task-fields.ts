import { z } from "zod";

export const titleSchema = z.string().trim().min(1).max(200);
export const attributes = z.strictObject({
  dueDate: z.iso.date().optional(),
  priority: z.enum(["高", "中", "低"]).optional(),
  effort: z.enum(["小", "中", "大"]).optional(),
});
export const createSchema = attributes.extend({
  title: titleSchema,
  parentId: z.string().min(1).optional(),
});
export const updateSchema = attributes
  .extend({ title: titleSchema.optional(), done: z.boolean().optional() })
  .refine((value) => Object.keys(value).length > 0);
export type Attributes = z.infer<typeof attributes>;
