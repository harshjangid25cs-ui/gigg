import * as z from "zod";
import { HttpApiError } from "@/lib/api/errors";

export const uuidSchema = z.uuid();

export const jobIdParamSchema = z.strictObject({
  id: z.uuid(),
});

export type JobIdParam = z.infer<typeof jobIdParamSchema>;

/**
 * Awaits Next.js 16 async route `params` and validates against a strict Zod schema.
 */
export async function parseParams<TSchema extends z.ZodType>(
  schema: TSchema,
  paramsPromise: Promise<unknown>
): Promise<z.infer<TSchema>> {
  const raw = await paramsPromise;
  return schema.parse(raw);
}

/**
 * Parses and strictly validates a JSON request body (rejecting unknown keys).
 */
export async function parseStrictJsonBody<TSchema extends z.ZodType>(
  schema: TSchema,
  request: Request
): Promise<z.infer<TSchema>> {
  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    throw new HttpApiError(400, "validation_failed", "Malformed JSON body");
  }
  return schema.parse(raw);
}
