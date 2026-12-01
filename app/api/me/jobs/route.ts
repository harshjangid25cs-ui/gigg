import { createGetMyJobsHandler } from "@/lib/api/handlers/jobs";

export const runtime = "nodejs";

export const GET = createGetMyJobsHandler();
