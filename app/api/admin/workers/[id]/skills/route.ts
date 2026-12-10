import { createAdminSetWorkerSkillHandler } from "@/lib/api/handlers/admin";

export const runtime = "nodejs";

export const PUT = createAdminSetWorkerSkillHandler();
