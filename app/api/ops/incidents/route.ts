import { createListOpsIncidentsHandler } from "@/lib/api/handlers/ops";

export const runtime = "nodejs";

export const GET = createListOpsIncidentsHandler();
