import * as z from "zod";

export const envSchema = z.object({
  DATABASE_URL: z.url(),
  MIGRATION_DATABASE_URL: z.url(),
});

export const runtimeEnvSchema = z.object({
  DATABASE_URL: z.url(),
  CRON_SECRET: z.string().min(16).optional(),
});

export const cronEnvSchema = z.object({
  CRON_SECRET: z.string().min(16),
});

export type Env = z.infer<typeof envSchema>;
export type RuntimeEnv = z.infer<typeof runtimeEnvSchema>;
export type CronEnv = z.infer<typeof cronEnvSchema>;

function parseSanitizedEnv<TSchema extends z.ZodType>(
  schema: TSchema,
  envSource: Record<string, string | undefined>
): z.infer<TSchema> {
  const parsed = schema.safeParse(envSource);
  if (!parsed.success) {
    // Extract only paths and standard messages, NEVER exposing raw input values
    const sanitizedIssues = parsed.error.issues.map((issue) => ({
      field: issue.path.join("."),
      code: issue.code,
      message: issue.message,
    }));
    const safeErrorMsg = `Invalid environment variables: ${JSON.stringify(sanitizedIssues)}`;
    console.error(`❌ ${safeErrorMsg}`);
    throw new Error(safeErrorMsg);
  }
  return parsed.data;
}

/**
 * Validates full tooling/migration environment variables (`DATABASE_URL` + `MIGRATION_DATABASE_URL`).
 * Guarantees that sensitive credential strings are NEVER printed to logs or error messages.
 */
export function getEnv(envSource: Record<string, string | undefined> = process.env): Env {
  return parseSanitizedEnv(envSchema, envSource);
}

/**
 * Validates runtime-only environment variables (`DATABASE_URL` only).
 * Used by server runtime code (`lib/db.ts`) so runtime never requires migration credentials.
 */
export function getRuntimeEnv(envSource: Record<string, string | undefined> = process.env): RuntimeEnv {
  return parseSanitizedEnv(runtimeEnvSchema, envSource);
}

/**
 * Validates cron/internal tick secret (`CRON_SECRET`, minimum 16 chars).
 * Called exclusively by `/api/internal/tick` so standard endpoints never require it.
 */
export function getCronEnv(envSource: Record<string, string | undefined> = process.env): CronEnv {
  return parseSanitizedEnv(cronEnvSchema, envSource);
}
