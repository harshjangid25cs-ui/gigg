import {
  createGetOpsWhatsappHandler,
  createPostOpsWhatsappHandler,
} from "@/lib/api/handlers/ops-whatsapp";

export const runtime = "nodejs";

export const GET = createGetOpsWhatsappHandler();
export const POST = createPostOpsWhatsappHandler();
