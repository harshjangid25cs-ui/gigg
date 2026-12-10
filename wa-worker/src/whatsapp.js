import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import QRCode from "qrcode";
import { BerryProtocol } from "berryprotocol";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export function resolveDataDir(envSource = process.env) {
  return envSource.WA_DATA_DIR
    ? path.resolve(envSource.WA_DATA_DIR)
    : path.resolve(__dirname, "../data");
}

/**
 * Normalizes a phone input into a WhatsApp JID (`91XXXXXXXXXX@s.whatsapp.net`).
 * 10-digit Indian mobile numbers (or 11-digit starting with 0) receive the 91 prefix.
 */
export function toJid(phone) {
  let digits = String(phone || "").replace(/\D/g, "");
  if (digits.length === 10) {
    digits = `91${digits}`;
  } else if (digits.length === 11 && digits.startsWith("0")) {
    digits = `91${digits.slice(1)}`;
  }
  return digits ? `${digits}@s.whatsapp.net` : "";
}

export class WhatsAppLink extends EventEmitter {
  status = "DISCONNECTED";
  phone = null;
  qr = null;
  pairing = null;
  client = null;
  sessionId = null;
  hadSession = false;
  #dataDir;
  #authDir;
  #dbPath;
  #metaPath;
  #reconnectTimer = null;
  #stopped = false;
  #attempt = 0;

  constructor(options = {}) {
    super();
    this.#dataDir = options.dataDir ?? resolveDataDir();
    this.#authDir = path.join(this.#dataDir, "berry_auth");
    this.#dbPath = path.join(this.#dataDir, "berry_store.db");
    this.#metaPath = path.join(this.#dataDir, "whatsapp_session.json");

    try {
      const meta = JSON.parse(fs.readFileSync(this.#metaPath, "utf8"));
      this.sessionId = meta.sessionId || null;
      this.phone = meta.phoneNumber || null;
      this.hadSession = meta.status === "CONNECTED";
    } catch {
      this.hadSession = false;
    }
  }

  state() {
    return {
      status: this.status,
      phone: this.phone,
      qrDataUrl: this.qr,
      pairingCode: this.pairing,
    };
  }

  #saveMeta() {
    fs.mkdirSync(this.#dataDir, { recursive: true });
    fs.writeFileSync(
      this.#metaPath,
      JSON.stringify(
        {
          sessionId: this.sessionId,
          phoneNumber: this.phone,
          status: this.status === "CONNECTED" ? "CONNECTED" : "PENDING",
          updatedAt: new Date().toISOString(),
        },
        null,
        2
      )
    );
  }

  async resume() {
    if (this.hadSession && this.sessionId) {
      await this.#spawn("resume");
    }
  }

  async linkWithQr(forceNew = false) {
    if (!forceNew && this.status === "QR_READY" && this.qr) {
      return this.qr;
    }

    this.sessionId = `wa_${Date.now()}`;
    await this.#wipe(false);

    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        if (this.qr) {
          resolve(this.qr);
        } else {
          reject(new Error("Timed out waiting for WhatsApp QR code generation (18s)"));
        }
      }, 18_000);

      this.once("qr", (qrDataUrl) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(qrDataUrl);
      });

      this.#spawn("qr").catch((err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      });
    });
  }

  async linkWithPairingCode(phone) {
    const jid = toJid(phone);
    if (!jid) {
      throw new Error("Invalid phone number");
    }

    this.sessionId = `wa_${Date.now()}`;
    await this.#wipe(false);

    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error("Timed out waiting for WhatsApp pairing code (18s)"));
      }, 18_000);

      this.once("pairing_code", ({ code }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(code);
      });

      this.#spawn("pairing", jid.split("@")[0]).catch((err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      });
    });
  }

  async #spawn(mode, phoneDigits) {
    await this.#teardown();
    this.#stopped = false;
    fs.mkdirSync(this.#authDir, { recursive: true });
    this.status = "CONNECTING";
    this.#saveMeta();

    const client = new BerryProtocol({
      sessionId: this.sessionId,
      authFolder: this.#authDir,
      databasePath: this.#dbPath,
      printQrInTerminal: false,
      reconnectDelayMs: 3000,
      reconnectMaxAttempts: 15,
    });
    this.client = client;

    let lastQr = null;
    const onQr = async (payload) => {
      const raw =
        typeof payload === "string"
          ? payload
          : payload?.value || payload?.qr || (payload ? String(payload) : "");
      if (!raw || raw === lastQr || this.status === "CONNECTED") return;
      lastQr = raw;

      this.qr = await QRCode.toDataURL(raw, {
        width: 320,
        margin: 2,
        errorCorrectionLevel: "M",
      });
      this.status = "QR_READY";
      this.emit("qr", this.qr);
    };

    client.on("auth.qr", ({ value }) => void onQr(value));
    client.on("qr", (v) => void onQr(v));
    client.on("auth.link", ({ value }) => void onQr(value));

    client.on("auth.pairing_code", ({ code }) => {
      this.pairing = code;
      this.status = "PAIRING_CODE_READY";
      this.emit("pairing_code", { code });
    });

    client.on("connection.open", () => {
      this.status = "CONNECTED";
      this.qr = null;
      this.pairing = null;
      this.#attempt = 0;
      try {
        const id = client.socket?.sock?.user?.id || client.socket?.sock?.user?.jid;
        if (id) {
          const num = id.split(":")[0].split("@")[0];
          this.phone = num.startsWith("91") && num.length === 12 ? num.slice(2) : num;
        }
      } catch {
        // Best-effort phone extraction from socket user JID
      }
      this.hadSession = true;
      this.#saveMeta();
      console.log(`[wa-worker] connected as ${this.phone || "linked device"}`);
    });

    client.on("connection.close", async ({ reason, statusCode }) => {
      console.warn(`[wa-worker] closed: reason=${reason} status=${statusCode}`);
      if (reason === "manual_logout" || statusCode === 401) {
        await this.#wipe(true);
        return;
      }
      if (this.status === "QR_READY" || this.status === "PAIRING_CODE_READY") {
        return;
      }
      this.status = "DISCONNECTED";
      if (!this.#stopped && this.hadSession) {
        this.#scheduleReconnect();
      }
    });

    client.on("protocol.error", ({ error }) => {
      console.error("[wa-worker] protocol error:", error);
    });

    const run =
      mode === "pairing"
        ? client.connectWithPairingCode(phoneDigits)
        : client.connectWithQr();
    run.catch((err) => console.warn(`[wa-worker] connect notice: ${err.message}`));
  }

  #scheduleReconnect() {
    clearTimeout(this.#reconnectTimer);
    const delay = Math.min(60_000, 3_000 * 2 ** this.#attempt++);
    this.#reconnectTimer = setTimeout(() => {
      this.#spawn("resume").catch(() => {});
    }, delay);
  }

  async #teardown() {
    clearTimeout(this.#reconnectTimer);
    if (this.client) {
      try {
        this.client.removeAllListeners?.();
        await this.client.disconnect();
      } catch {
        // Ignore teardown errors
      }
      this.client = null;
    }
  }

  async #wipe(emitLoggedOut) {
    this.#stopped = true;
    await this.#teardown();
    try {
      fs.rmSync(this.#authDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
    for (const file of [
      this.#dbPath,
      `${this.#dbPath}-wal`,
      `${this.#dbPath}-shm`,
      this.#metaPath,
    ]) {
      try {
        fs.rmSync(file, { force: true });
      } catch {
        // Ignore cleanup errors
      }
    }
    this.status = "DISCONNECTED";
    this.phone = null;
    this.qr = null;
    this.pairing = null;
    this.hadSession = false;
    if (emitLoggedOut) {
      this.emit("logged_out");
    }
  }

  async logout() {
    await this.#wipe(true);
  }

  async send(to, text) {
    if (!this.client || this.status !== "CONNECTED") {
      return { ok: false, error: `WhatsApp not connected (${this.status})` };
    }
    const jid = toJid(to);
    if (!jid) {
      return { ok: false, error: "Invalid recipient" };
    }
    try {
      const res = await this.client.sendText(jid, text);
      return { ok: true, id: res?.id ?? null };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/closed|socket/i.test(msg)) {
        this.status = "DISCONNECTED";
        this.#scheduleReconnect();
      }
      return { ok: false, error: msg };
    }
  }
}
