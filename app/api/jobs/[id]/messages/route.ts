import {
  createListJobMessagesHandler,
  createPostJobMessageHandler,
} from "@/lib/api/handlers/messages";

export const runtime = "nodejs";

export const GET = createListJobMessagesHandler();
export const POST = createPostJobMessageHandler();
