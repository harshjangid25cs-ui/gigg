import { createGetMeHandler } from "@/lib/api/handlers/auth";

export const runtime = "nodejs";

export const GET = createGetMeHandler();
