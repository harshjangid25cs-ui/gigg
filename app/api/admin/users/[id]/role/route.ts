import { createAdminSetUserRoleHandler } from "@/lib/api/handlers/admin";

export const runtime = "nodejs";

export const PATCH = createAdminSetUserRoleHandler();
