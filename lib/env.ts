import * as z from "zod";

export const envSchema = z.object({
  DATABASE_URL: z.url(),
  MIGRATION_DATABASE_URL: z.url(),
});

export type Env = z.infer<typeof envSchema>;

/**
 * Validates runtime environment variables.
 * Guarantees that sensitive credential strings (such as database passwords)
 * are NEVER printed to logs or included in error messages.
 */
export function getEnv(envSource: Record<string, string | undefined> = process.env): Env {
  const parsed = envSchema.safeParse(envSource);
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
