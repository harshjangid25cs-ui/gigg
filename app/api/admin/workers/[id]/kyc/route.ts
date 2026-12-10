import { createAdminReviewWorkerKycHandler } from "@/lib/api/handlers/admin";

export const runtime = "nodejs";

export const POST = createAdminReviewWorkerKycHandler();
