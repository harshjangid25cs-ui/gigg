import { createAdminPaymentsHandler } from "@/lib/api/handlers/admin";

export const runtime = "nodejs";

export const GET = createAdminPaymentsHandler();
