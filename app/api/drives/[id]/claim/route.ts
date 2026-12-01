import { createClaimDriveHandler } from "@/lib/api/handlers/drives";

export const runtime = "nodejs";

export const POST = createClaimDriveHandler();
