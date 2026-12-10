import { LOGIN_OTP_CONFIG } from "@/lib/config";
import { getWhatsappWorkerEnv, type WhatsappWorkerEnv } from "@/lib/env";

export type SendOtpInput = {
  phoneE164: string;
  phoneDigits10: string;
  code: string;
  name?: string | null;
  appName?: string | null;
  template?: string | null;
};

export interface OtpTransportProvider {
  readonly id: string;
  sendOtp(input: SendOtpInput): Promise<void>;
}

export class OtpDeliveryError extends Error {
  constructor(message = "Failed to deliver verification code") {
    super(message);
    this.name = "OtpDeliveryError";
  }
}

export class OtpTransportUnavailableError extends Error {
  constructor(
    message = "WhatsApp OTP delivery service is not configured (WA_WORKER_URL / WA_WORKER_SECRET missing)"
  ) {
    super(message);
    this.name = "OtpTransportUnavailableError";
  }
}

export function formatWhatsAppOtpMessage(
  code: string,
  name?: string | null,
  options?: { appName?: string | null; template?: string | null }
): string {
  const ttlMinutes = Math.round(LOGIN_OTP_CONFIG.ttlSeconds / 60);
  const appName = options?.appName?.trim() || "Giggs";
  const customTemplate = options?.template?.trim();

  if (customTemplate) {
    return customTemplate
      .replace(/\{\{app_name\}\}/g, appName)
      .replace(/\{\{code\}\}/g, code)
      .replace(/\{\{ttl_minutes\}\}/g, String(ttlMinutes))
      .replace(/\{\{name\}\}/g, name?.trim() || "there");
  }

  const greeting = name ? `Hello ${name}, ` : "";
  return (
    `${appName} Verification Code\n\n` +
    `${greeting}your one-time login code is: ${code}\n` +
    `Valid for ${ttlMinutes} minutes. Do not share this code with anyone.`
  );
}

/**
 * Sends 6-digit login OTPs via the external WhatsApp worker (`WA_WORKER_URL`)
 * authenticated solely with Bearer `WA_WORKER_SECRET`. No CORS headers exposed.
 */
export class WhatsAppWorkerOtpProvider implements OtpTransportProvider {
  readonly id = "whatsapp_worker";
  private readonly workerEnv: WhatsappWorkerEnv;

  constructor(workerEnv: WhatsappWorkerEnv) {
    this.workerEnv = workerEnv;
  }

  async sendOtp(input: SendOtpInput): Promise<void> {
    const res = await fetch(`${this.workerEnv.url}/send`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.workerEnv.secret}`,
      },
      body: JSON.stringify({
        to: input.phoneDigits10,
        text: formatWhatsAppOtpMessage(input.code, input.name, {
          appName: input.appName,
          template: input.template,
        }),
      }),
      signal: AbortSignal.timeout(10_000),
      cache: "no-store",
    }).catch(() => {
      throw new OtpDeliveryError("WhatsApp verification worker unreachable");
    });

    if (!res.ok) {
      throw new OtpDeliveryError(`WhatsApp verification service returned ${res.status}`);
    }
  }
}

/**
 * Offline / CI test transport allowed ONLY under `NODE_ENV === "test"`
 * or explicit non-production `ALLOW_OFFLINE_OTP_DEV === "true"`.
 * Never returns plaintext OTPs in HTTP responses.
 */
export class OfflineTestOtpProvider implements OtpTransportProvider {
  readonly id = "offline_test";
  private readonly onSend?: (input: SendOtpInput) => void | Promise<void>;

  constructor(onSend?: (input: SendOtpInput) => void | Promise<void>) {
    this.onSend = onSend;
  }

  async sendOtp(input: SendOtpInput): Promise<void> {
    if (this.onSend) {
      await this.onSend(input);
    }
  }
}

export function createDefaultOtpProvider(
  envSource: Record<string, string | undefined> = process.env
): OtpTransportProvider {
  const workerEnv = getWhatsappWorkerEnv(envSource);
  if (workerEnv) {
    return new WhatsAppWorkerOtpProvider(workerEnv);
  }

  const nodeEnv = envSource.NODE_ENV ?? process.env.NODE_ENV;
  const allowDevOffline =
    (envSource.ALLOW_OFFLINE_OTP_DEV ?? process.env.ALLOW_OFFLINE_OTP_DEV) ===
    "true";

  if (nodeEnv === "production") {
    throw new OtpTransportUnavailableError(
      "WhatsApp OTP transport must be configured in production"
    );
  }

  if (nodeEnv === "test" || allowDevOffline) {
    return new OfflineTestOtpProvider();
  }

  throw new OtpTransportUnavailableError();
}
