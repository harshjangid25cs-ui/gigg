import { createPayUpiHandler } from "@/lib/api/handlers/payments";

export const runtime = "nodejs";

export const POST = createPayUpiHandler();
