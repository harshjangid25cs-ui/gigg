import { createAdminSetJobPriceHandler } from "@/lib/api/handlers/admin";

export const runtime = "nodejs";

export const PATCH = createAdminSetJobPriceHandler();
