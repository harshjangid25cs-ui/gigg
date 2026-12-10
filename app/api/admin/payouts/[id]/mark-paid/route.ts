import { createAdminMarkPayoutPaidHandler } from "@/lib/api/handlers/admin";

export const runtime = "nodejs";

export const POST = createAdminMarkPayoutPaidHandler();
