import { createFileWarrantyClaimHandler } from "@/lib/api/handlers/warranty";

export const runtime = "nodejs";

export const POST = createFileWarrantyClaimHandler();
