import { createRespondRevisionHandler } from "@/lib/api/handlers/revisions";

export const runtime = "nodejs";

export const POST = createRespondRevisionHandler();
