import { Readable } from "node:stream";
import type http from "node:http";
import { describe, expect, it } from "vitest";
import { formatWhatsAppOtpMessage } from "@/lib/auth/otp-provider";
import { toJid, WhatsAppLink } from "../../wa-worker/src/whatsapp.js";
import {
  handleWorkerRequest,
  verifyBearerSecret,
} from "../../wa-worker/src/server.js";

const WORKER_SECRET = "wa-worker-unit-test-secret-32-chars!";

async function invokeWorker(params: {
  method: string;
  url: string;
  headers?: Record<string, string>;
  body?: unknown;
  wa: WhatsAppLink;
}) {
  const payload =
    params.body !== undefined ? JSON.stringify(params.body) : "";
  const req = Readable.from(
    payload ? [Buffer.from(payload, "utf8")] : []
  ) as unknown as http.IncomingMessage;
  req.method = params.method;
  req.url = params.url;
  req.headers = params.headers ?? {};

  let statusCode = 0;
  let rawOut = "";
  const res = {
    writeHead(code: number) {
      statusCode = code;
      return this;
    },
    end(chunk?: string | Buffer) {
      if (chunk) {
        rawOut += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      }
      return this;
    },
  } as unknown as http.ServerResponse;

  await handleWorkerRequest(req, res, { wa: params.wa, secret: WORKER_SECRET });
  return {
    status: statusCode,
    json: rawOut ? (JSON.parse(rawOut) as Record<string, unknown>) : {},
  };
}

describe("WhatsApp OTP Sender Worker & Template Unit Tests", () => {
  it("normalizes Indian phone numbers to WhatsApp JIDs via toJid()", () => {
    expect(toJid("9876543210")).toBe("919876543210@s.whatsapp.net");
    expect(toJid("09876543210")).toBe("919876543210@s.whatsapp.net");
    expect(toJid("+91 98765-43210")).toBe("919876543210@s.whatsapp.net");
    expect(toJid("")).toBe("");
  });

  it("formats OTP messages with live appName and custom templates", () => {
    const defaultMsg = formatWhatsAppOtpMessage("123456", "Aarav", {
      appName: "Giggs Pro",
    });
    expect(defaultMsg).toContain("Giggs Pro Verification Code");
    expect(defaultMsg).toContain("Hello Aarav,");
    expect(defaultMsg).toContain("123456");

    const customMsg = formatWhatsAppOtpMessage("654321", "Priya", {
      appName: "Giggs Prime",
      template: "{{app_name}}: Hi {{name}}, use {{code}} within {{ttl_minutes}}m.",
    });
    expect(customMsg).toBe("Giggs Prime: Hi Priya, use 654321 within 5m.");
  });

  it("verifies bearer secrets strictly and fails closed on worker HTTP handlers", async () => {
    expect(verifyBearerSecret(`Bearer ${WORKER_SECRET}`, WORKER_SECRET)).toBe(true);
    expect(verifyBearerSecret("Bearer wrong-secret", WORKER_SECRET)).toBe(false);
    expect(verifyBearerSecret("", WORKER_SECRET)).toBe(false);
    expect(verifyBearerSecret(`Bearer ${WORKER_SECRET}`, "short")).toBe(false);

    const wa = new WhatsAppLink({ dataDir: "./wa-worker/data-unit-test-unused" });

    const healthRes = await invokeWorker({
      method: "GET",
      url: "/health",
      wa,
    });
    expect(healthRes.status).toBe(200);
    expect(healthRes.json).toEqual({
      ok: true,
    });

    const unauthStatus = await invokeWorker({
      method: "GET",
      url: "/status",
      wa,
    });
    expect(unauthStatus.status).toBe(401);

    const authStatus = await invokeWorker({
      method: "GET",
      url: "/status",
      headers: { authorization: `Bearer ${WORKER_SECRET}` },
      wa,
    });
    expect(authStatus.status).toBe(200);
    expect(authStatus.json).toEqual({
      status: "DISCONNECTED",
      phone: null,
      qrDataUrl: null,
      pairingCode: null,
    });

    const sendDisconnected = await invokeWorker({
      method: "POST",
      url: "/send",
      headers: { authorization: `Bearer ${WORKER_SECRET}` },
      body: { to: "9876543210", text: "Test OTP" },
      wa,
    });
    expect(sendDisconnected.status).toBe(502);
    expect(sendDisconnected.json).toMatchObject({ ok: false });

    const badPairing = await invokeWorker({
      method: "POST",
      url: "/link/pairing-code",
      headers: { authorization: `Bearer ${WORKER_SECRET}` },
      body: {},
      wa,
    });
    expect(badPairing.status).toBe(400);

    const logoutRes = await invokeWorker({
      method: "POST",
      url: "/logout",
      headers: { authorization: `Bearer ${WORKER_SECRET}` },
      wa,
    });
    expect(logoutRes.status).toBe(200);
    expect(logoutRes.json).toEqual({ ok: true, status: "DISCONNECTED" });
  });

  it("imports wa-worker/src/pg-boot.js cleanly without ReferenceError", async () => {
    const mod = await import("../../wa-worker/src/pg-boot.js");
    expect(typeof mod.restoreSessionFromPostgres).toBe("function");
    expect(typeof mod.syncSessionToPostgres).toBe("function");
  });
});
