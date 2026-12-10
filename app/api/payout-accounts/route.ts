import {
  createGetMyPayoutAccountsHandler,
  createUpsertMyPayoutAccountHandler,
} from "@/lib/api/handlers/payout-accounts";

export const runtime = "nodejs";

export const GET = createGetMyPayoutAccountsHandler();
export const POST = createUpsertMyPayoutAccountHandler();
