"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { STORAGE_CONFIG } from "@/lib/config";
import { stripImageExifToFile } from "@/lib/client-image";
import { AlertIcon, MessagesIcon, ShieldIcon } from "@/components/shell/Icons";
import type { JobMessageDto } from "@/lib/api/handlers/messages";

type MessagesFetchResponse = {
  job_id: string;
  box_code: string | null;
  channel_closed_at: string | null;
  can_send: boolean;
  messages: JobMessageDto[];
  next_cursor: string | null;
  has_more: boolean;
};

function formatMessageTime(iso: string): string {
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return iso;
  return dt.toLocaleString("en-IN", {
    timeZone: "Asia/Kolkata",
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function JobMessageThread({
  jobId,
  currentUserId,
  jobTitle,
  boxCode,
  initialChannelClosedAt,
  initialCanSend,
  detailHref,
  pollIntervalMs,
}: {
  jobId: string;
  currentUserId: string;
  jobTitle: string;
  boxCode: string;
  initialChannelClosedAt: string | null;
  initialCanSend: boolean;
  detailHref: string;
  pollIntervalMs: number;
}) {
  const [messages, setMessages] = useState<JobMessageDto[]>([]);
  const [channelClosedAt, setChannelClosedAt] = useState<string | null>(
    initialChannelClosedAt
  );
  const [canSend, setCanSend] = useState<boolean>(initialCanSend);
  const [loading, setLoading] = useState<boolean>(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [bodyInput, setBodyInput] = useState("");
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [signedUrls, setSignedUrls] = useState<Record<string, string>>({});

  const cursorRef = useRef<string | null>(null);
  const signedKeysRef = useRef<Set<string>>(new Set());
  const signingInFlightRef = useRef<Set<string>>(new Set());
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const signAttachmentRead = useCallback(async (objectKey: string) => {
    if (
      signedKeysRef.current.has(objectKey) ||
      signingInFlightRef.current.has(objectKey)
    ) {
      return;
    }
    signingInFlightRef.current.add(objectKey);

    try {
      const res = await fetch("/api/files/sign-read", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ object_key: objectKey }),
      });
      if (!res.ok) return;
      const data = (await res.json()) as { url?: string };
      if (data.url) {
        signedKeysRef.current.add(objectKey);
        setSignedUrls((prev) => ({ ...prev, [objectKey]: data.url! }));
      }
    } catch {
      // Best-effort signed preview
    } finally {
      signingInFlightRef.current.delete(objectKey);
    }
  }, []);

  const mergeMessages = useCallback(
    (incoming: JobMessageDto[]) => {
      if (incoming.length === 0) return;
      setMessages((prev) => {
        const seen = new Set(prev.map((m) => m.id));
        const added = incoming.filter((m) => !seen.has(m.id));
        if (added.length === 0) return prev;
        return [...prev, ...added];
      });
      for (const msg of incoming) {
        if (msg.attachment_path) {
          void signAttachmentRead(msg.attachment_path);
        }
      }
    },
    [signAttachmentRead]
  );

  // Initial load + incremental cursor polling with AbortController & visibility pause
  useEffect(() => {
    cursorRef.current = null;

    let timerId: ReturnType<typeof setInterval> | null = null;
    let activeController: AbortController | null = null;
    let mounted = true;

    async function fetchIncremental(isInitial: boolean) {
      if (
        !isInitial &&
        typeof document !== "undefined" &&
        document.visibilityState === "hidden"
      ) {
        return;
      }

      activeController?.abort();
      const controller = new AbortController();
      activeController = controller;

      try {
        const query = cursorRef.current
          ? `?cursor=${encodeURIComponent(cursorRef.current)}`
          : "";
        const res = await fetch(`/api/jobs/${jobId}/messages${query}`, {
          method: "GET",
          cache: "no-store",
          signal: controller.signal,
        });

        if (!res.ok) {
          if (mounted) {
            setLoadError("Unable to load messages for this job right now.");
            setLoading(false);
          }
          return;
        }

        const data = (await res.json()) as MessagesFetchResponse;
        if (!mounted) return;

        setChannelClosedAt(data.channel_closed_at);
        setCanSend(data.can_send);
        if (data.next_cursor) {
          cursorRef.current = data.next_cursor;
        }
        mergeMessages(data.messages);
        setLoadError(null);
        setLoading(false);
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") {
          return;
        }
        if (mounted) {
          setLoadError("Network error while refreshing messages.");
          setLoading(false);
        }
      }
    }

    function startPolling() {
      if (timerId !== null) return;
      timerId = setInterval(() => {
        void fetchIncremental(false);
      }, pollIntervalMs);
    }

    function stopPolling() {
      if (timerId !== null) {
        clearInterval(timerId);
        timerId = null;
      }
    }

    function onVisibilityChange() {
      if (document.visibilityState === "hidden") {
        stopPolling();
        activeController?.abort();
      } else {
        void fetchIncremental(false);
        startPolling();
      }
    }

    void fetchIncremental(true);

    if (
      typeof document === "undefined" ||
      document.visibilityState !== "hidden"
    ) {
      startPolling();
    }

    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      mounted = false;
      stopPolling();
      activeController?.abort();
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [jobId, mergeMessages, pollIntervalMs]);

  function handleFileChange(e: React.ChangeEvent<HTMLInputElement>) {
    setSendError(null);
    const file = e.target.files?.[0] ?? null;
    if (!file) {
      setSelectedFile(null);
      return;
    }

    const mime = file.type.split(";")[0]?.trim().toLowerCase() ?? "";
    if (
      !(STORAGE_CONFIG.allowedMimeTypes as readonly string[]).includes(mime)
    ) {
      setSendError("Please select a JPEG, PNG, or WebP attachment.");
      setSelectedFile(null);
      return;
    }

    if (file.size <= 0 || file.size > STORAGE_CONFIG.uploadMaxBytes) {
      setSendError("Attachment must be under 5 MiB.");
      setSelectedFile(null);
      return;
    }

    setSelectedFile(file);
  }

  async function uploadMessageAttachment(file: File): Promise<string> {
    const cleanFile = await stripImageExifToFile(file);
    const mime = cleanFile.type.split(";")[0]?.trim().toLowerCase() ?? "image/jpeg";
    const presignRes = await fetch("/api/uploads/presign", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        job_id: jobId,
        purpose: "message_attachment",
        content_type: mime,
        size: cleanFile.size,
      }),
    });

    const presignPayload = (await presignRes.json()) as {
      upload_url?: string;
      object_key?: string;
      error?: { message?: string };
    };

    if (!presignRes.ok || !presignPayload.upload_url || !presignPayload.object_key) {
      throw new Error(
        presignPayload.error?.message ?? "Could not prepare attachment upload."
      );
    }

    const putRes = await fetch(presignPayload.upload_url, {
      method: "PUT",
      headers: { "Content-Type": mime },
      body: cleanFile,
    });

    if (!putRes.ok) {
      throw new Error("Uploading attachment to storage failed.");
    }

    return presignPayload.object_key;
  }

  async function handleSendMessage(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (sending) return;

    const cleanBody = bodyInput.trim();
    if (!cleanBody && !selectedFile) {
      setSendError("Write a message or choose an image attachment to send.");
      return;
    }

    setSending(true);
    setSendError(null);

    try {
      let attachmentKey: string | undefined;
      if (selectedFile) {
        attachmentKey = await uploadMessageAttachment(selectedFile);
      }

      const res = await fetch(`/api/jobs/${jobId}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...(cleanBody ? { body: cleanBody } : {}),
          ...(attachmentKey ? { attachment_key: attachmentKey } : {}),
        }),
      });

      const payload = (await res.json()) as Partial<JobMessageDto> & {
        error?: { message?: string };
      };

      if (!res.ok || !payload.id) {
        setSendError(
          payload.error?.message ?? "Could not send your message right now."
        );
        setSending(false);
        return;
      }

      const newMsg = payload as JobMessageDto;
      mergeMessages([newMsg]);
      setBodyInput("");
      setSelectedFile(null);
      if (fileInputRef.current) {
        fileInputRef.current.value = "";
      }
      setSending(false);
    } catch (err) {
      setSendError(
        err instanceof Error
          ? err.message
          : "Network error while sending message."
      );
      setSending(false);
    }
  }

  const isClosed = channelClosedAt !== null || !canSend;

  return (
    <section className="rounded-lg bg-surface border border-border overflow-hidden flex flex-col">
      <div className="flex flex-wrap items-center justify-between gap-sm bg-subtle border-b border-border p-md md:px-lg">
        <div>
          <div className="flex items-center gap-xs">
            <MessagesIcon
              className="w-[var(--spacing-md)] h-[var(--spacing-md)] shrink-0 text-primary"
              aria-hidden="true"
            />
            <h2 className="text-h2 font-semibold text-primary">{jobTitle}</h2>
          </div>
          <p className="text-body-sm text-secondary mt-xs tabular-nums">
            Box {boxCode} · Ephemeral in-app chat (no phone numbers shared)
          </p>
        </div>

        <Link
          href={detailHref}
          className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border border-border text-label-sm font-semibold hover:bg-neutral transition-colors w-full sm:w-auto"
        >
          View Job Details
        </Link>
      </div>

      <div className="p-md md:p-lg flex flex-col gap-md">
        {loadError ? (
          <div
            role="alert"
            className="rounded-md bg-warning-container text-on-warning-container p-sm border border-warning text-body-sm font-semibold flex items-center gap-xs"
          >
            <AlertIcon aria-hidden="true" />
            <span>{loadError}</span>
          </div>
        ) : null}

        {loading ? (
          <div className="flex flex-col gap-sm py-md" aria-busy="true">
            <div className="h-[var(--spacing-tap-min)] rounded-md bg-subtle border border-border" />
            <div className="h-[var(--spacing-tap-min)] rounded-md bg-subtle border border-border" />
          </div>
        ) : messages.length === 0 ? (
          <div className="rounded-md bg-subtle p-md border border-border">
            <p className="text-body-md text-secondary">
              No messages yet. Coordinate arrival timing or parts questions here.
            </p>
          </div>
        ) : (
          <ul
            data-testid="job-messages-list"
            className="flex flex-col gap-sm list-none p-0 m-0"
          >
            {messages.map((msg) => {
              const isOwn = msg.sender_id === currentUserId;
              const previewUrl = msg.attachment_path
                ? signedUrls[msg.attachment_path]
                : undefined;

              return (
                <li
                  key={msg.id}
                  className={`flex flex-col ${
                    isOwn ? "items-end" : "items-start"
                  }`}
                >
                  <div
                    className={`w-full max-w-[var(--prose-max-width)] rounded-lg p-md border flex flex-col gap-xs ${
                      isOwn
                        ? "bg-primary text-on-primary border-primary"
                        : "bg-surface text-primary border-border"
                    }`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-xs">
                      <span
                        className={`text-label-sm font-semibold ${
                          isOwn ? "text-on-primary" : "text-primary"
                        }`}
                      >
                        {isOwn ? "You" : msg.sender_name}
                      </span>
                      <span
                        className={`text-label-sm tabular-nums ${
                          isOwn ? "text-on-primary" : "text-secondary"
                        }`}
                      >
                        {formatMessageTime(msg.created_at)}
                      </span>
                    </div>

                    {msg.body ? (
                      <p
                        className={`text-body-md whitespace-pre-wrap break-words ${
                          isOwn ? "text-on-primary" : "text-primary"
                        }`}
                      >
                        {msg.body}
                      </p>
                    ) : null}

                    {msg.attachment_path ? (
                      previewUrl ? (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img
                          src={previewUrl}
                          alt={`Attachment from ${msg.sender_name}`}
                          width={480}
                          height={320}
                          loading="lazy"
                          className="rounded-sm border border-border w-full h-auto mt-xs bg-surface"
                        />
                      ) : (
                        <span
                          className={`text-body-sm ${
                            isOwn ? "text-on-primary" : "text-secondary"
                          }`}
                        >
                          Loading attachment preview...
                        </span>
                      )
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {isClosed ? (
        <div
          data-testid="channel-closed-banner"
          className="bg-subtle p-md md:px-lg border-t border-border flex items-center gap-sm text-secondary"
        >
          <ShieldIcon aria-hidden="true" />
          <p className="text-body-sm font-semibold">
            Channel closed — message history remains readable for dispute &amp; warranty records.
          </p>
        </div>
      ) : (
        <form
          onSubmit={(e) => void handleSendMessage(e)}
          className="flex flex-col gap-md bg-subtle border-t border-border p-md md:px-lg"
        >
          <div className="flex flex-col gap-xs">
            <label
              htmlFor="job-message-input"
              className="text-label-lg font-semibold text-primary"
            >
              Message
            </label>
            <textarea
              id="job-message-input"
              rows={2}
              value={bodyInput}
              onChange={(e) => setBodyInput(e.target.value)}
              maxLength={2000}
              placeholder="Share arrival notes, gate code, or repair details..."
              className="w-full min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border border-border text-body-md placeholder:text-secondary"
            />
          </div>

          <div className="flex flex-col gap-xs">
            <label
              htmlFor="job-message-attachment"
              className="text-label-lg font-semibold text-primary"
            >
              Photo attachment (optional)
            </label>
            <input
              ref={fileInputRef}
              id="job-message-attachment"
              type="file"
              accept="image/jpeg,image/png,image/webp"
              onChange={handleFileChange}
              className="w-full min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border border-border text-body-md"
            />
          </div>

          {sendError ? (
            <div
              role="alert"
              className="rounded-md bg-danger-container text-on-danger-container p-sm border border-danger text-body-sm font-semibold flex items-center gap-xs"
            >
              <AlertIcon aria-hidden="true" />
              <span>{sendError}</span>
            </div>
          ) : null}

          <div className="flex justify-end">
            <button
              type="submit"
              disabled={sending}
              className="inline-flex items-center justify-center min-h-tap-min px-lg py-sm rounded-md bg-tertiary text-on-tertiary text-label-lg font-semibold hover:bg-tertiary-container disabled:bg-disabled disabled:text-on-disabled transition-colors w-full md:w-auto"
            >
              {sending ? "Sending..." : "Send Message"}
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
