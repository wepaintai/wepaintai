/**
 * Shared Replicate / AI provider HTTP & image validation helpers (no Convex
 * functions here). Encodes the billing-relevant distinction between a request
 * the provider never accepted (refundable) and one it accepted (billed).
 */
import {
  inspectImageBytes,
  type AllowedImageMimeType,
} from "./imageValidation";

const REPLICATE_API = "https://api.replicate.com/v1/predictions";

export const MAX_REPLICATE_TIMEOUT_MS = 300_000;
export const REPLICATE_CREATE_TIMEOUT_MS = 15_000;
export const REPLICATE_POLL_REQUEST_TIMEOUT_MS = 10_000;
export const REPLICATE_CANCEL_TIMEOUT_MS = 5_000;
export const GEMINI_FETCH_TIMEOUT_MS = 90_000;
export const IMAGE_DOWNLOAD_TIMEOUT_MS = 30_000;
export const MAX_REPLICATE_OUTPUT_BYTES = 20 * 1024 * 1024; // 20 MiB
// Lossless 2048x2048 PNG canvas captures routinely exceed 5 MiB; 10 MiB decoded
// (~13.3 MiB base64) keeps action args safely under Convex's 16 MiB limit.
export const MAX_INPUT_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MiB

export type CreatePredictionResult =
  | { kind: "accepted"; id: string }
  // The provider never accepted the request: HTTP error (4xx validation,
  // 5xx), malformed response without a prediction id, or a network error.
  | { kind: "rejected"; httpStatus?: number; message: string };

export type PollPredictionResult =
  | { kind: "succeeded"; output: unknown }
  | { kind: "failed"; error: string }
  // Deadline reached while the prediction was still running, or the status
  // endpoint kept failing until the deadline / returned a non-retryable error.
  | { kind: "timeout" }
  | { kind: "poll_error"; message: string };

export type InputImageMimeType = AllowedImageMimeType;

export interface ValidatedImage {
  bytes: Uint8Array<ArrayBuffer>;
  mimeType: AllowedImageMimeType;
  width: number;
  height: number;
}

export interface ValidatedDataUrl {
  bytes: Uint8Array<ArrayBuffer>;
  mimeType: InputImageMimeType;
  base64: string;
  dataUrl: string;
  width: number;
  height: number;
}

function stripControlChars(input: string): string {
  let out = "";
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    out += code < 0x20 || code === 0x7f ? " " : input[i];
  }
  return out;
}

/** Produce a compact single-line message safe for server logs. */
export function sanitizeErrorMessage(error: unknown, fallback = "Unknown error"): string {
  const raw = error instanceof Error ? error.message : typeof error === "string" ? error : fallback;
  const cleaned = stripControlChars(raw)
    .replace(/(?:Bearer|Token)\s+[A-Za-z0-9._-]+/gi, "[redacted]")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return fallback;
  return cleaned.length > 200 ? `${cleaned.slice(0, 197)}...` : cleaned;
}

/**
 * Sanitize raw provider failure messages (e.g. Replicate `prediction.error`)
 * before persisting or returning them to clients: strips stack traces, HTML,
 * URLs, credentials, and control characters, and caps length.
 */
export function sanitizeProviderError(raw: string): string {
  const withoutTrace = raw
    .replace(/Traceback \(most recent call last\)[\s\S]*/i, "")
    .replace(/\r?\n\s*at\s+[\s\S]*/m, "");
  if (/^\s*<(?:!doctype|html|head|body|svg|script)/i.test(withoutTrace)) {
    return "Provider reported an error";
  }
  const cleaned = stripControlChars(withoutTrace)
    .replace(/https?:\/\/\S+/gi, "[url]")
    .replace(/(?:Bearer|Token)\s+[A-Za-z0-9._-]+/gi, "[redacted]")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) {
    return "Provider reported an error";
  }
  return cleaned.length > 200 ? `${cleaned.slice(0, 197)}...` : cleaned;
}

/**
 * Perform a `fetch` guarded by an AbortController timeout so hanging upstream
 * connections cannot pin an action until Convex's execution limit.
 */
export async function fetchWithTimeout(
  url: string,
  init: RequestInit | undefined,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const clampedMs = Math.max(1, Math.floor(timeoutMs));
  const timer = setTimeout(() => controller.abort(), clampedMs);
  const externalSignal = init?.signal;
  const onExternalAbort = () => controller.abort();

  if (externalSignal) {
    if (externalSignal.aborted) {
      clearTimeout(timer);
      controller.abort();
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
    if (externalSignal) {
      externalSignal.removeEventListener("abort", onExternalAbort);
    }
  }
}

export function replicateTimeoutMs(): number {
  const parsed = parseInt(process.env.REPLICATE_TIMEOUT_SECONDS || "180", 10);
  const seconds = Number.isFinite(parsed) && parsed > 0 ? parsed : 180;
  return Math.min(seconds * 1000, MAX_REPLICATE_TIMEOUT_MS);
}

function pollIntervalMs(): number {
  const parsed = parseInt(process.env.REPLICATE_POLL_INTERVAL_MS || "1000", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 1000;
}

/**
 * Progressive delay between non-terminal status polls: starts at
 * `baseIntervalMs` for fast completions and steps up smoothly toward 5x
 * (capped at 5s, while preserving small test intervals).
 */
export function computePollDelayMs(baseIntervalMs: number, nonTerminalPolls: number): number {
  const maxDelay = Math.max(baseIntervalMs, Math.min(baseIntervalMs * 5, 5_000));
  const steps = Math.floor(Math.max(0, nonTerminalPolls - 2) / 2);
  const multiplier = Math.min(5, 1 + steps * 0.5);
  return Math.min(Math.round(baseIntervalMs * multiplier), maxDelay);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function createPrediction(
  token: string,
  body: unknown,
): Promise<CreatePredictionResult> {
  let response: Response;
  try {
    response = await fetchWithTimeout(
      REPLICATE_API,
      {
        method: "POST",
        headers: {
          Authorization: `Token ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      },
      REPLICATE_CREATE_TIMEOUT_MS,
    );
  } catch (error) {
    return {
      kind: "rejected",
      message: sanitizeErrorMessage(error, "Network error"),
    };
  }

  if (!response.ok) {
    const text = await response.text().catch(() => "");
    return {
      kind: "rejected",
      httpStatus: response.status,
      message: sanitizeErrorMessage(text, `HTTP ${response.status}`),
    };
  }

  try {
    const prediction = (await response.json()) as { id?: unknown };
    if (typeof prediction?.id === "string" && prediction.id.length > 0) {
      return { kind: "accepted", id: prediction.id };
    }
  } catch {
    // fall through
  }
  return { kind: "rejected", httpStatus: response.status, message: "Missing prediction id" };
}

function isRetryablePollStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

/**
 * Poll a prediction until it reaches a terminal status or the wall-clock
 * deadline passes. Transient status-check failures (network errors, 408/429,
 * 5xx) are retried with exponential backoff instead of failing the operation,
 * while healthy long-running polls step up progressively.
 */
export async function pollPrediction(
  token: string,
  predictionId: string,
  opts: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<PollPredictionResult> {
  const timeoutMs = opts.timeoutMs ?? replicateTimeoutMs();
  const intervalMs = opts.intervalMs ?? pollIntervalMs();
  const deadline = Date.now() + timeoutMs;
  let consecutiveErrors = 0;
  let nonTerminalPolls = 0;

  while (Date.now() < deadline) {
    const remainingBeforeFetch = deadline - Date.now();
    if (remainingBeforeFetch <= 0) break;

    try {
      const response = await fetchWithTimeout(
        `${REPLICATE_API}/${encodeURIComponent(predictionId)}`,
        {
          headers: { Authorization: `Token ${token}` },
        },
        Math.min(REPLICATE_POLL_REQUEST_TIMEOUT_MS, remainingBeforeFetch),
      );
      if (response.ok) {
        const status = (await response.json()) as {
          status?: string;
          output?: unknown;
          error?: unknown;
        };
        consecutiveErrors = 0;
        if (status.status === "succeeded") {
          return { kind: "succeeded", output: status.output };
        }
        if (status.status === "failed" || status.status === "canceled") {
          const error =
            typeof status.error === "string" && status.error
              ? status.error
              : status.status === "canceled"
                ? "Prediction was canceled"
                : "Prediction failed";
          return { kind: "failed", error };
        }
        nonTerminalPolls += 1;
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        const delay = computePollDelayMs(intervalMs, nonTerminalPolls);
        await sleep(Math.min(delay, remaining));
        continue;
      }
      if (!isRetryablePollStatus(response.status)) {
        const text = await response.text().catch(() => "");
        return {
          kind: "poll_error",
          message: `Status check failed (${response.status}) ${sanitizeErrorMessage(text, "")}`.trim(),
        };
      }
    } catch {
      // Network error, timeout, or malformed JSON: transient, retry with backoff.
    }

    consecutiveErrors += 1;
    const backoff = Math.min(intervalMs * 2 ** Math.min(consecutiveErrors, 6), 10_000);
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await sleep(Math.min(backoff, remaining));
  }

  return { kind: "timeout" };
}

/** Best-effort cancellation so a timed-out prediction stops accruing cost. */
export async function cancelPrediction(token: string, predictionId: string): Promise<void> {
  try {
    await fetchWithTimeout(
      `${REPLICATE_API}/${encodeURIComponent(predictionId)}/cancel`,
      {
        method: "POST",
        headers: { Authorization: `Token ${token}` },
      },
      REPLICATE_CANCEL_TIMEOUT_MS,
    );
  } catch (error) {
    console.warn(
      "[replicate] Failed to cancel prediction",
      predictionId,
      sanitizeErrorMessage(error),
    );
  }
}

/**
 * Normalize a prediction output into an HTTPS URL. Handles Replicate's
 * occasional character-array output (`["h","t","t","p",...]`). Returns null
 * when no usable HTTPS URL is present.
 */
export function extractOutputUrl(output: unknown): string | null {
  let url: unknown;
  if (Array.isArray(output)) {
    if (
      output.length > 10 &&
      output.every((item) => typeof item === "string" && item.length === 1)
    ) {
      url = output.join("");
    } else {
      url = output[0];
    }
  } else if (typeof output === "string") {
    url = output;
  } else if (output && typeof output === "object") {
    const obj = output as Record<string, unknown>;
    url = obj.url ?? obj.image ?? obj[0];
  }
  if (typeof url !== "string" || url.length <= 8) {
    return null;
  }
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:") return null;
    return parsed.href;
  } catch {
    return null;
  }
}

/**
 * Allowlist Replicate's HTTPS image delivery hosts (`replicate.delivery`,
 * `pbxt.replicate.delivery`, and other `*.replicate.delivery` subdomains) so
 * compromised or unexpected prediction outputs cannot trigger SSRF.
 */
export function isAllowedReplicateDeliveryUrl(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  if (parsed.username || parsed.password) return false;
  if (parsed.port && parsed.port !== "443") return false;
  const host = parsed.hostname.toLowerCase();
  if (!host || host.startsWith(".") || host.includes("..")) return false;
  return host === "replicate.delivery" || host.endsWith(".replicate.delivery");
}

async function readResponseBytesWithCap(
  response: Response,
  maxBytes: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const declaredLength = response.headers.get("content-length");
  if (declaredLength !== null) {
    const declared = Number(declaredLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`Image exceeds maximum allowed size (${maxBytes} bytes)`);
    }
  }

  if (!response.body) {
    const buf = await response.arrayBuffer();
    if (buf.byteLength > maxBytes) {
      throw new Error(`Image exceeds maximum allowed size (${maxBytes} bytes)`);
    }
    return new Uint8Array(buf);
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`Image exceeds maximum allowed size (${maxBytes} bytes)`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/**
 * Download a Replicate output image safely:
 * - enforces HTTPS on an allowlisted Replicate delivery host;
 * - refuses HTTP redirects (`redirect: "error"`);
 * - enforces a 30s timeout across connection and body streaming;
 * - streams the body under a hard byte cap (default 20 MiB);
 * - validates the binary image header with `inspectImageBytes` and returns
 *   the decoded MIME type so stored blobs cannot carry HTML/SVG XSS.
 */
export async function fetchAndValidateReplicateImage(
  url: string,
  maxBytes: number = MAX_REPLICATE_OUTPUT_BYTES,
): Promise<ValidatedImage> {
  if (!isAllowedReplicateDeliveryUrl(url)) {
    throw new Error("Disallowed image delivery URL");
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), IMAGE_DOWNLOAD_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      redirect: "error",
      signal: controller.signal,
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`Failed to download image (HTTP ${response.status})`);
    }
    const bytes = await readResponseBytesWithCap(response, maxBytes);
    if (bytes.byteLength === 0) {
      throw new Error("Downloaded image is empty");
    }
    const decoded = inspectImageBytes(bytes);
    if (!decoded) {
      throw new Error("Downloaded file is not a valid image");
    }
    return {
      bytes,
      mimeType: decoded.mimeType,
      width: decoded.width,
      height: decoded.height,
    };
  } finally {
    clearTimeout(timer);
  }
}

const IMAGE_DATA_URL_RE = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/;
const IMAGE_DATA_URL_WITH_GIF_RE = /^data:image\/(png|jpeg|webp|gif);base64,([A-Za-z0-9+/]+={0,2})$/;

function formatByteLimitLabel(maxBytes: number): string {
  const mb = maxBytes / (1024 * 1024);
  return Number.isInteger(mb) ? `${mb} MB` : `${mb.toFixed(1)} MB`;
}

/**
 * Validate a client-supplied base64 image data URL before reserving tokens or
 * calling any AI provider: enforces `data:image/(png|jpeg|webp[|gif]);base64,`,
 * caps decoded size at `maxBytes` (default 10 MiB), and validates the decoded
 * image bytes via `inspectImageBytes`.
 */
export function validateImageDataUrl(
  imageData: string,
  maxBytes: number = MAX_INPUT_IMAGE_BYTES,
  opts?: { allowGif?: boolean },
): { ok: true; value: ValidatedDataUrl } | { ok: false; error: string } {
  if (!imageData || typeof imageData !== "string") {
    return { ok: false, error: "Canvas data is empty" };
  }

  const limitLabel = formatByteLimitLabel(maxBytes);
  // Fast encoded-length cap before running regex or base64 decoding.
  const maxEncodedLen = Math.ceil(maxBytes / 3) * 4 + 64;
  if (imageData.length > maxEncodedLen) {
    return { ok: false, error: `Image data exceeds the ${limitLabel} limit.` };
  }

  const allowGif = opts?.allowGif === true;
  const match = (allowGif ? IMAGE_DATA_URL_WITH_GIF_RE : IMAGE_DATA_URL_RE).exec(imageData);
  if (!match) {
    return {
      ok: false,
      error: allowGif
        ? "Image data must be a base64-encoded PNG, JPEG, WebP, or GIF data URL."
        : "Image data must be a base64-encoded PNG, JPEG, or WebP data URL.",
    };
  }

  const base64 = match[2];
  if (base64.length === 0 || base64.length % 4 !== 0) {
    return { ok: false, error: "Invalid base64 image data." };
  }

  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  const estimatedBytes = (base64.length / 4) * 3 - padding;
  if (estimatedBytes <= 0 || estimatedBytes > maxBytes) {
    return { ok: false, error: `Image data exceeds the ${limitLabel} limit.` };
  }

  let binaryString: string;
  try {
    binaryString = atob(base64);
  } catch {
    return { ok: false, error: "Invalid base64 image data." };
  }

  if (binaryString.length === 0 || binaryString.length > maxBytes) {
    return { ok: false, error: `Image data exceeds the ${limitLabel} limit.` };
  }

  const bytes = new Uint8Array(new ArrayBuffer(binaryString.length));
  for (let i = 0; i < binaryString.length; i++) {
    bytes[i] = binaryString.charCodeAt(i);
  }

  const decoded = inspectImageBytes(bytes);
  const allowedDecoded =
    decoded !== null &&
    (decoded.mimeType === "image/png" ||
      decoded.mimeType === "image/jpeg" ||
      decoded.mimeType === "image/webp" ||
      (allowGif && decoded.mimeType === "image/gif"));
  if (!allowedDecoded) {
    return {
      ok: false,
      error: allowGif
        ? "Image data is not a valid PNG, JPEG, WebP, or GIF image."
        : "Image data is not a valid PNG, JPEG, or WebP image.",
    };
  }

  return {
    ok: true,
    value: {
      bytes,
      mimeType: decoded.mimeType,
      base64,
      dataUrl: `data:${decoded.mimeType};base64,${base64}`,
      width: decoded.width,
      height: decoded.height,
    },
  };
}

/**
 * Decode and validate a base64 image returned by an AI provider (e.g. Gemini)
 * under a hard byte cap, verifying binary headers with `inspectImageBytes`.
 */
export function decodeAndValidateBase64Image(
  rawBase64: string,
  maxBytes: number = MAX_REPLICATE_OUTPUT_BYTES,
): ValidatedImage {
  const cleaned = rawBase64.replace(/\s+/g, "");
  const maxEncodedLen = Math.ceil(maxBytes / 3) * 4 + 4;
  if (!cleaned || cleaned.length > maxEncodedLen) {
    throw new Error(`Image exceeds maximum allowed size (${maxBytes} bytes)`);
  }

  const binaryString = atob(cleaned);
  if (binaryString.length === 0) {
    throw new Error("Provider returned empty image data");
  }
  if (binaryString.length > maxBytes) {
    throw new Error(`Image exceeds maximum allowed size (${maxBytes} bytes)`);
  }

  const bytes = new Uint8Array(new ArrayBuffer(binaryString.length));
  for (let i = 0; i < binaryString.length; i++) {
    bytes[i] = binaryString.charCodeAt(i);
  }

  const decoded = inspectImageBytes(bytes);
  if (!decoded) {
    throw new Error("Provider returned invalid image data");
  }

  return {
    bytes,
    mimeType: decoded.mimeType,
    width: decoded.width,
    height: decoded.height,
  };
}

export const BILLED_FAILURE_NOTE =
  "The provider had already started processing this request, so the token was not refunded.";
export const REFUNDED_FAILURE_NOTE = "Your token was refunded.";

export function isModerationError(message: string): boolean {
  return /E005|flagged|moderation|sensitive/i.test(message);
}
