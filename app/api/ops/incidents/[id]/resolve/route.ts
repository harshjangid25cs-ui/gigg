import { createResolveIncidentHandler } from "@/lib/api/handlers/ops";

export const runtime = "nodejs";

export const POST = createResolveIncidentHandler();
