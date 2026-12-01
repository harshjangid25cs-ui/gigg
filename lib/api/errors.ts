import { NextResponse } from "next/server";
import * as z from "zod";
import { ForbiddenRoleError, UnauthenticatedError } from "@/lib/auth";

export type ApiErrorCode =
  | "validation_failed"
  | "unauthenticated"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "already_taken"
  | "rule_violation"
  | "internal_error";

export type ApiErrorBody = {
  error: {
    code: ApiErrorCode;
    message: string;
    details?: Record<string, unknown>;
  };
};

export type MappedApiError = {
  status: number;
  code: ApiErrorCode;
  message: string;
  details?: Record<string, unknown>;
};

export class HttpApiError extends Error {
  readonly status: number;
  readonly code: ApiErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(
    status: number,
    code: ApiErrorCode,
    message: string,
    details?: Record<string, unknown>
  ) {
    super(message);
    this.name = "HttpApiError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function extractPgError(
  err: unknown
): { code?: string; message: string } | null {
  if (typeof err !== "object" || err === null) {
    return null;
  }

  const candidate = err as {
    code?: unknown;
    message?: unknown;
    cause?: unknown;
  };

  if (typeof candidate.code === "string") {
    return {
      code: candidate.code,
      message:
        typeof candidate.message === "string"
          ? candidate.message
          : "Database error",
    };
  }

  if (typeof candidate.cause === "object" && candidate.cause !== null) {
    const cause = candidate.cause as { code?: unknown; message?: unknown };
    if (typeof cause.code === "string") {
      return {
        code: cause.code,
        message:
          typeof cause.message === "string"
            ? cause.message
            : "Database error",
      };
    }
  }

  return null;
}

/**
 * Maps auth, Zod, HTTP, and Postgres errors cleanly onto docs/API_CONTRACTS.md statuses.
 */
export function mapApiError(err: unknown): MappedApiError {
  if (err instanceof HttpApiError) {
    return {
      status: err.status,
      code: err.code,
      message: err.message,
      ...(err.details ? { details: err.details } : {}),
    };
  }

  if (err instanceof UnauthenticatedError) {
    return {
      status: 401,
      code: "unauthenticated",
      message: err.message,
    };
  }

  if (err instanceof ForbiddenRoleError) {
    return {
      status: 403,
      code: "forbidden",
      message: err.message,
    };
  }

  if (err instanceof z.ZodError) {
    const details = err.issues
      .map((issue) => {
        const path = issue.path.length > 0 ? `${issue.path.join(".")}: ` : "";
        return `${path}${issue.message}`;
      })
      .join("; ");
    return {
      status: 400,
      code: "validation_failed",
      message: details || "Invalid request input",
    };
  }

  const pgErr = extractPgError(err);
  if (pgErr?.code) {
    if (pgErr.code === "42501") {
      const msg = pgErr.message;
      return {
        status: 403,
        code: "forbidden",
        message: /not_approved_member|not an approved member/i.test(msg)
          ? "Not an approved member for this society drive"
          : "You are not authorized to perform this action",
      };
    }

    if (pgErr.code === "22P02") {
      return {
        status: 400,
        code: "validation_failed",
        message: "Invalid input identifier format",
      };
    }

    if (pgErr.code === "23505") {
      return {
        status: 409,
        code: "conflict",
        message: "Resource conflict: duplicate active record",
      };
    }

    if (pgErr.code === "P0001") {
      const msg = pgErr.message;
      if (/(job|payment) not found|not_found/i.test(msg)) {
        return {
          status: 404,
          code: "not_found",
          message: /payment not found/i.test(msg)
            ? "Requested payment was not found"
            : "Requested job was not found",
        };
      }
      if (/^validation_failed/i.test(msg)) {
        return {
          status: 400,
          code: "validation_failed",
          message: msg,
        };
      }
      if (/^already_paid/i.test(msg)) {
        return {
          status: 409,
          code: "conflict",
          message: "This job has already been paid",
        };
      }
      if (/^hold_already_released/i.test(msg)) {
        return {
          status: 409,
          code: "conflict",
          message: "Warranty hold has already been settled",
        };
      }
      if (/^claim_already_exists/i.test(msg)) {
        return {
          status: 409,
          code: "conflict",
          message: "A warranty claim already exists for this job",
        };
      }
      if (/^warranty_window_expired/i.test(msg)) {
        return {
          status: 409,
          code: "conflict",
          message: "The 48-hour warranty window has expired",
        };
      }
      if (/^already_taken/i.test(msg)) {
        return {
          status: 409,
          code: "already_taken",
          message: "This job has already been claimed by another worker",
        };
      }
      if (/^otp_locked/i.test(msg)) {
        return {
          status: 409,
          code: "conflict",
          message: "Arrival OTP verification is temporarily locked due to too many failed attempts",
        };
      }
      if (
        /^(rule_violation|service_inactive|drive_skill_mismatch|invalid_location|kyc_not_verified)|after_photo_path|required to complete|cannot revert|must revert|no pending price revision|no open dispute/i.test(
          msg
        )
      ) {
        return {
          status: 422,
          code: "rule_violation",
          message: msg,
        };
      }
      return {
        status: 409,
        code: "conflict",
        message: msg,
      };
    }
  }

  return {
    status: 500,
    code: "internal_error",
    message: "Internal server error",
  };
}

export function apiErrorResponse(err: unknown): NextResponse<ApiErrorBody> {
  const mapped = mapApiError(err);
  return NextResponse.json(
    {
      error: {
        code: mapped.code,
        message: mapped.message,
        ...(mapped.details ? { details: mapped.details } : {}),
      },
    },
    {
      status: mapped.status,
      headers: {
        "Cache-Control": "no-store",
      },
    }
  );
}
