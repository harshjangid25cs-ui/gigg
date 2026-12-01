import { createListOpenDrivesHandler } from "@/lib/api/handlers/drives";

export const runtime = "nodejs";

export const GET = createListOpenDrivesHandler();
