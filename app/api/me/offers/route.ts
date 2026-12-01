import { createGetMyOffersHandler } from "@/lib/api/handlers/offers";

export const runtime = "nodejs";

export const GET = createGetMyOffersHandler();
