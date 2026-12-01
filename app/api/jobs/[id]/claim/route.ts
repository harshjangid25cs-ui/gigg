import { createClaimJobHandler } from "@/lib/api/handlers/jobs";

export const runtime = "nodejs";

export const POST = createClaimJobHandler();
