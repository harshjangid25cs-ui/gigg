/**
 * Formats an integer paisa amount into en-IN rupee currency text (`₹500`, `₹1,25,000.50`).
 * Never uses floating-point rupee inputs for money formatting.
 */
export function formatRupeesFromPaise(paise: number): string {
  const safePaise = Number.isFinite(paise) ? Math.round(paise) : 0;
  const rupees = safePaise / 100;
  const hasFraction = safePaise % 100 !== 0;

  return new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    minimumFractionDigits: hasFraction ? 2 : 0,
    maximumFractionDigits: hasFraction ? 2 : 0,
  }).format(rupees);
}

/**
 * Converts a decimal rupee string or number (`"500.00"`, `525.5`) into integer paise cleanly.
 */
export function rupeesToPaise(amount: string | number): number {
  if (typeof amount === "number") {
    if (!Number.isFinite(amount)) {
      throw new Error("Invalid numeric rupee amount");
    }
    return Math.round(amount * 100);
  }

  const trimmed = amount.trim();
  const match = /^(-?)(\d+)(?:\.(\d{1,2})\d*)?$/.exec(trimmed);
  if (!match) {
    throw new Error("Invalid rupee amount format");
  }

  const sign = match[1] === "-" ? -1 : 1;
  const whole = Number.parseInt(match[2] ?? "0", 10);
  const fracRaw = match[3] ?? "";
  const frac = Number.parseInt(fracRaw.padEnd(2, "0"), 10);
  return sign * (whole * 100 + frac);
}

/**
 * Convenience helper converting a server rupee value (`numeric(10,2)` string or number)
 * via integer paise into `en-IN` formatted rupees.
 */
export function formatRupees(amount: string | number): string {
  return formatRupeesFromPaise(rupeesToPaise(amount));
}

/**
 * Formats a non-negative integer paisa amount into exact 2-decimal rupee string (`numeric(10,2)`).
 * Zero floating-point arithmetic.
 */
export function paiseToDecimalString(paise: number): string {
  if (!Number.isInteger(paise) || paise < 0) {
    throw new Error("paiseToDecimalString requires a non-negative integer");
  }
  const whole = Math.floor(paise / 100);
  const rem = paise % 100;
  return `${whole}.${String(rem).padStart(2, "0")}`;
}
