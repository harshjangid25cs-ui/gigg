import { createSubmitRatingHandler } from "@/lib/api/handlers/ratings";

export const runtime = "nodejs";

export const POST = createSubmitRatingHandler();
