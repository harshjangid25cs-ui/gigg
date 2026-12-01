import { createFileIncidentHandler } from "@/lib/api/handlers/incidents";

export const runtime = "nodejs";

export const POST = createFileIncidentHandler();
