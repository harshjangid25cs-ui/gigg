import React from "react";
import { redirect } from "next/navigation";
import { withActor } from "@/lib/db";
import { getServerComponentActor } from "@/lib/server-auth";
import { WhatsAppLoginForm } from "@/components/auth/WhatsAppLoginForm";

export const dynamic = "force-dynamic";

export default async function LoginPage() {
  const actor = await getServerComponentActor();

  if (actor) {
    const userRow = await withActor(actor, async (trx) => {
      return await trx
        .selectFrom("users")
        .select(["id", "role", "onboarded_at"])
        .where("id", "=", actor.userId)
        .executeTakeFirst();
    });

    if (userRow) {
      if (
        !userRow.onboarded_at &&
        (userRow.role === "customer" || userRow.role === "worker")
      ) {
        redirect("/onboarding");
      }
      redirect("/profile");
    }
  }

  return <WhatsAppLoginForm />;
}
