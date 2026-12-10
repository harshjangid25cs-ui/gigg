import { createUpdatePlatformSettingsHandler } from "@/lib/api/handlers/admin";

export const runtime = "nodejs";

export const PATCH = createUpdatePlatformSettingsHandler();
