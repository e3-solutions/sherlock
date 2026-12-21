/**
 * Hourly commit counters per collector for the Jolly Roger capture stall alert
 * (COR-5105). Counts and ids only, never content. The caller presents a
 * dedicated token; only its SHA-256 digest is configured here.
 */
import {
  discardBody,
  functionMode,
  type Mode,
  relay,
} from "../_shared/relay.ts";

const MAX_BODY = 131072;
// The new service gives its own read 15 s.
const RELAY_TIMEOUT_MS = 20_000;
const RELAY_MAX_BODY_BYTES = 24 * 1024 * 1024;
const MAX_SESSION_IDS = 2000;
const SESSION_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_LOOKBACK_MS = 40 * 24 * 3600 * 1000;

type Env = (name: string) => string | undefined;

function json(status: number, value: unknown): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
    },
  });
}

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );
  return [...new Uint8Array(digest)].map((byte) =>
    byte.toString(16).padStart(2, "0")
  ).join("");
}

function sameDigest(left: string, right: string): boolean {
  if (!/^[0-9a-f]{64}$/.test(left) || !/^[0-9a-f]{64}$/.test(right)) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < 64; i++) diff |= left.charCodeAt(i) ^ right.charCodeAt(i);
  return diff === 0;
}

function backendKey(env: Env): string {
  const modern = env("SUPABASE_SECRET_KEYS");
  if (modern) {
    const key = (JSON.parse(modern) as Record<string, unknown>).default;
    if (typeof key === "string" && key.startsWith("sb_secret_")) return key;
  }
  const legacy = env("SUPABASE_SERVICE_ROLE_KEY");
  if (legacy) return legacy;
  throw new Error("backend key unavailable");
}

export interface ActivityQuery {
  since: string;
  session_ids: string[];
}

export function validRequest(
  value: unknown,
  now: number,
): ActivityQuery | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const item = value as Record<string, unknown>;
  if (
    Object.keys(item).some((key) => key !== "since" && key !== "session_ids")
  ) return null;
  const since = Date.parse(String(item.since));
  if (
    typeof item.since !== "string" || !Number.isFinite(since) || since > now ||
    since < now - MAX_LOOKBACK_MS
  ) return null;
  const ids = item.session_ids ?? [];
  if (
    !Array.isArray(ids) || ids.length > MAX_SESSION_IDS ||
    ids.some((id) => typeof id !== "string" || !SESSION_ID.test(id))
  ) return null;
  return { since: new Date(since).toISOString(), session_ids: ids as string[] };
}

// Calls the database function through the Supabase REST API.
async function readThroughRest(
  query: ActivityQuery,
  env: Env,
  fetcher: typeof fetch,
): Promise<unknown> {
  const url = env("SUPABASE_URL");
  if (!url) throw new Error("SUPABASE_URL is unset");
  const key = backendKey(env);
  const headers: Record<string, string> = {
    apikey: key,
    "content-type": "application/json",
  };
  if (!key.startsWith("sb_secret_")) headers.authorization = `Bearer ${key}`;
  const response = await fetcher(
    `${url}/rest/v1/rpc/sherlock_collector_activity`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        p_since: query.since,
        p_session_ids: query.session_ids,
      }),
    },
  );
  if (!response.ok) throw new Error(`REST answered ${response.status}`);
  return await response.json();
}

// `readActivity` rejects when the counters cannot be read. The Cloud Run
// service passes one that asks Postgres directly (services/ingest).
export async function handle(
  request: Request,
  env: Env = (name) => Deno.env.get(name),
  fetcher: typeof fetch = fetch,
  now: () => number = Date.now,
  readActivity: (query: ActivityQuery) => Promise<unknown> = (query) =>
    readThroughRest(query, env, fetcher),
): Promise<Response> {
  if (request.method !== "POST") {
    return json(405, { error: "method_not_allowed" });
  }
  let mode: Mode;
  try {
    mode = functionMode(env);
  } catch (error) {
    console.error((error as Error).message);
    return json(503, { error: "unavailable" });
  }
  if (mode.kind === "paused") {
    await discardBody(request, RELAY_TIMEOUT_MS);
    return json(503, { error: "unavailable" });
  }
  if (mode.kind === "relay") {
    // The new service checks the caller's token.
    const answer = await relay(request, {
      target: mode.target,
      functionName: "sherlock-collector-activity",
      requestHeaders: [
        "content-type",
        "accept",
        "user-agent",
        "x-capture-alerts-token",
      ],
      timeoutMs: RELAY_TIMEOUT_MS,
      maxBodyBytes: RELAY_MAX_BODY_BYTES,
      fetcher,
    });
    if (typeof answer !== "string") return answer;
    return answer === "too_large"
      ? json(413, { error: "too_large" })
      : json(503, { error: "unavailable" });
  }
  const expected = env("SHERLOCK_COLLECTOR_ACTIVITY_TOKEN_SHA256") ?? "";
  const token = request.headers.get("x-capture-alerts-token") ?? "";
  if (!token || !sameDigest(await sha256(token), expected)) {
    return json(401, { error: "token" });
  }
  const text = await request.text();
  if (text.length > MAX_BODY) return json(413, { error: "too_large" });
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return json(400, { error: "invalid_body" });
  }
  const query = validRequest(body, now());
  if (!query) return json(400, { error: "invalid_request" });
  try {
    return json(200, await readActivity(query));
  } catch {
    return json(503, { error: "unavailable" });
  }
}

if (import.meta.main) Deno.serve((request) => handle(request));
