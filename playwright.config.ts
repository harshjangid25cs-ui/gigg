import { defineConfig, devices } from "@playwright/test";
import { assertLocalDbUrl } from "./scripts/assert-local-db.mjs";

const PORT = 3005;
const E2E_R2_PORT = 3006;
const BASE_URL = `http://127.0.0.1:${PORT}`;
const E2E_SESSION_SECRET =
  process.env.SESSION_SIGNING_SECRET ??
  "giggs-e2e-test-session-signing-secret-32-chars";
const E2E_OTP_HMAC_SECRET =
  process.env.OTP_HMAC_SECRET ??
  "giggs-e2e-test-otp-hmac-secret-32-chars!!";
const E2E_ARRIVAL_OTP_SECRET =
  process.env.ARRIVAL_OTP_SECRET ??
  "giggs-e2e-test-arrival-otp-secret-32-char";
const E2E_WA_PORT = 3007;
const E2E_WA_WORKER_URL = `http://127.0.0.1:${E2E_WA_PORT}`;
const E2E_WA_WORKER_SECRET =
  process.env.WA_WORKER_SECRET ??
  "giggs-e2e-test-wa-worker-secret-32-chars!";
const E2E_DATABASE_URL =
  process.env.E2E_DATABASE_URL ??
  "postgres://giggs_app_local:giggs_app_local@127.0.0.1:5433/giggs_dev?sslmode=disable";
const E2E_R2_ENDPOINT = `http://127.0.0.1:${E2E_R2_PORT}`;

assertLocalDbUrl(E2E_DATABASE_URL);
process.env.SESSION_SIGNING_SECRET = E2E_SESSION_SECRET;
process.env.OTP_HMAC_SECRET = E2E_OTP_HMAC_SECRET;
process.env.ARRIVAL_OTP_SECRET = E2E_ARRIVAL_OTP_SECRET;
process.env.E2E_R2_PORT = String(E2E_R2_PORT);
process.env.E2E_WA_PORT = String(E2E_WA_PORT);
process.env.WA_WORKER_SECRET = E2E_WA_WORKER_SECRET;

export default defineConfig({
  testDir: "./tests/e2e",
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: 0,
  workers: 1,
  reporter: [["list"]],
  use: {
    baseURL: BASE_URL,
    trace: "on-first-retry",
    headless: true,
  },
  projects: [
    {
      name: "chromium",
      use: {
        ...devices["Desktop Chrome"],
      },
    },
  ],
  webServer: {
    command: `npm run build && next start -p ${PORT} -H 127.0.0.1`,
    url: BASE_URL,
    reuseExistingServer: false,
    timeout: 180000,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      DATABASE_URL: E2E_DATABASE_URL,
      SESSION_SIGNING_SECRET: E2E_SESSION_SECRET,
      OTP_HMAC_SECRET: E2E_OTP_HMAC_SECRET,
      ARRIVAL_OTP_SECRET: E2E_ARRIVAL_OTP_SECRET,
      WA_WORKER_URL: E2E_WA_WORKER_URL,
      WA_WORKER_SECRET: E2E_WA_WORKER_SECRET,
      R2_ACCOUNT_ID: "e2e-local-account",
      R2_ACCESS_KEY_ID: "e2e-access-key",
      R2_SECRET_ACCESS_KEY: "e2e-secret-key",
      R2_BUCKET_NAME: "giggs-e2e",
      R2_ENDPOINT_OVERRIDE: E2E_R2_ENDPOINT,
    },
  },
});
