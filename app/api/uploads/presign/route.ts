import { createPresignUploadHandler } from "@/lib/api/handlers/uploads";

export const runtime = "nodejs";

export const POST = createPresignUploadHandler();
