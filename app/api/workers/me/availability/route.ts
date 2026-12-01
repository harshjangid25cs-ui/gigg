import { createSetAvailabilityHandler } from "@/lib/api/handlers/workers";

export const runtime = "nodejs";

export const POST = createSetAvailabilityHandler();
