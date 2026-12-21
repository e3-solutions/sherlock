import { IngestError } from "./contract.ts";

// Google Cloud Storage access for code that runs on Cloud Run: which bucket
// holds the raw objects, their URLs, and the runtime service account's token.
// Objects keep the paths they have in the Supabase `telemetry-raw` bucket.

const GCS_ORIGIN = "https://storage.googleapis.com";
const METADATA_TOKEN_URL =
  "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token";
// The metadata server hands out the same token until it has under five minutes
// left, so asking again inside that window always yields a new one.
export const TOKEN_REFRESH_MARGIN_MS = 4 * 60_000;
export const TOKEN_REQUEST_TIMEOUT_MS = 5_000;
// The bucket is one URL path segment, so nothing that could change the path.
const BUCKET_NAME = /^[a-z0-9][a-z0-9._-]{1,220}[a-z0-9]$/;

function invalidConfiguration(message: string): IngestError {
  return new IngestError("invalid_configuration", message, 500);
}

// The bucket to use, or null for Supabase Storage (the default).
export function configuredGcsBucket(
  environment: (name: string) => string | undefined,
): string | null {
  const backend = environment("SHERLOCK_RAW_STORAGE")?.trim() || "supabase";
  if (backend === "supabase") return null;
  if (backend !== "gcs") {
    throw invalidConfiguration("SHERLOCK_RAW_STORAGE must be supabase or gcs");
  }
  const bucket = environment("SHERLOCK_RAW_GCS_BUCKET")?.trim();
  if (!bucket) {
    throw invalidConfiguration(
      "SHERLOCK_RAW_GCS_BUCKET is required when SHERLOCK_RAW_STORAGE is gcs",
    );
  }
  if (!BUCKET_NAME.test(bucket)) {
    throw invalidConfiguration("SHERLOCK_RAW_GCS_BUCKET is not a bucket name");
  }
  return bucket;
}

export function gcsObjectUrl(bucket: string, path: string): string {
  const encoded = path.split("/").map(encodeURIComponent).join("/");
  return `${GCS_ORIGIN}/${bucket}/${encoded}`;
}

export class AccessTokenError extends Error {
  readonly code = "storage_token_unavailable";
}

export interface AccessTokens {
  get(signal: AbortSignal): Promise<string>;
  // Forgets a token that Storage refused, so the next call asks for another.
  invalidate(token: string): void;
}

interface CachedToken {
  token: string;
  expiresAt: number;
}

function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    work.then(resolve, reject).finally(() =>
      signal.removeEventListener("abort", abort)
    );
  });
}

export class MetadataAccessTokens implements AccessTokens {
  private cached: CachedToken | null = null;
  private refreshing: Promise<CachedToken> | null = null;

  constructor(
    private readonly fetcher: typeof fetch = (input, init) =>
      fetch(input, init),
    private readonly now: () => number = Date.now,
  ) {}

  async get(signal: AbortSignal): Promise<string> {
    const cached = this.cached;
    if (cached && this.now() < cached.expiresAt - TOKEN_REFRESH_MARGIN_MS) {
      return cached.token;
    }
    // Concurrent requests share one refresh; its limit is its own, so one
    // caller running out of time does not cancel it for the others.
    if (!this.refreshing) {
      this.refreshing = this.request().finally(() => {
        this.refreshing = null;
      });
      this.refreshing.catch(() => undefined);
    }
    try {
      return (await untilAborted(this.refreshing, signal)).token;
    } catch (error) {
      if (signal.aborted) throw error;
      // A failed early refresh does not matter while the old token works.
      if (this.cached && this.now() < this.cached.expiresAt) {
        return this.cached.token;
      }
      throw error;
    }
  }

  invalidate(token: string): void {
    if (this.cached?.token === token) this.cached = null;
  }

  private async request(): Promise<CachedToken> {
    let value: { access_token?: unknown; expires_in?: unknown };
    try {
      const response = await this.fetcher(METADATA_TOKEN_URL, {
        headers: { "Metadata-Flavor": "Google" },
        signal: AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new AccessTokenError(
          `the metadata server answered ${response.status}`,
        );
      }
      value = await response.json();
    } catch (error) {
      if (error instanceof AccessTokenError) throw error;
      // The cause could quote the response, which holds the token.
      throw new AccessTokenError("the metadata server could not be read");
    }
    const { access_token: token, expires_in: seconds } = value ?? {};
    if (
      typeof token !== "string" || !token ||
      typeof seconds !== "number" || !Number.isFinite(seconds)
    ) {
      throw new AccessTokenError("the metadata server returned no token");
    }
    this.cached = { token, expiresAt: this.now() + seconds * 1_000 };
    return this.cached;
  }
}
