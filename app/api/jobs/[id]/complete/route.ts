import { createCompleteJobHandler } from "@/lib/api/handlers/jobs";

export const runtime = "nodejs";

export const POST = createCompleteJobHandler();
