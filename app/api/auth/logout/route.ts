import { createLogoutHandler } from "@/lib/api/handlers/auth";

export const runtime = "nodejs";

const handleLogout = createLogoutHandler();

export async function POST(request: Request): Promise<Response> {
  return handleLogout(request);
}
