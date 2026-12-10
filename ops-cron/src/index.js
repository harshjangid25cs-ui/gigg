const opsCronWorker = {
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(runOpsCron(env));
  },
};

export default opsCronWorker;

async function runOpsCron(env) {
  const tasks = [];

  if (env.WA_WORKER_URL) {
    const waHealthUrl = `${String(env.WA_WORKER_URL).replace(/\/+$/, "")}/health`;
    tasks.push(
      fetch(waHealthUrl, { method: "GET" })
        .then((res) => {
          if (!res.ok) {
            console.warn(`[ops-cron] wa-worker health status=${res.status}`);
          }
        })
        .catch((err) => {
          console.warn("[ops-cron] wa-worker ping failed:", err?.message ?? err);
        })
    );
  }

  if (env.GIGGS_BASE_URL && env.CRON_SECRET) {
    const tickUrl = `${String(env.GIGGS_BASE_URL).replace(/\/+$/, "")}/api/internal/tick`;
    tasks.push(
      fetch(tickUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.CRON_SECRET}`,
        },
      })
        .then(async (res) => {
          if (!res.ok) {
            console.error(`[ops-cron] tick failed status=${res.status}`);
          }
        })
        .catch((err) => {
          console.error("[ops-cron] tick request error:", err?.message ?? err);
        })
    );
  }

  await Promise.all(tasks);
}
