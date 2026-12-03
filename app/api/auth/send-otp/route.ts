import { createSendOtpHandler } from "@/lib/api/handlers/auth";

export const runtime = "nodejs";

export const POST = createSendOtpHandler();
