// The two modes that take an Edge Function off its database, for moving
// ingest to another host while collectors still have the old URL saved:
// "paused" answers every request with a retryable error, and "relay" passes it
// to the same function on the new host. See docs/gcp-hosting.md.

type Environment = (name: string) => string | undefined;

export type Mode =
  | { kind: "normal" }
  | { kind: "paused" }
  | { kind: "relay"; target: URL };

// Marks a relayed request, so that a second relay refuses it.
export const RELAYED_HEADER = "x-sherlock-relayed";
const PASSED_RESPONSE_HEADERS = [
  "content-type",
  "cache-control",
  "retry-after",
];
// The least time given to taking in the rest of a body after a failure.
const DISCARD_MIN_MS = 1_000;

// Throws on a value it does not understand. Callers must then answer an error
// and not fall back to the database, which may already have moved.
export function functionMode(environment: Environment): Mode {
  const paused = environment("SHERLOCK_PAUSED")?.trim() || "false";
  if (paused !== "true" && paused !== "false") {
    throw new Error("SHERLOCK_PAUSED must be true or false");
  }
  const target = relayTarget(environment);
  // Paused wins, so the relay can be configured before the pause ends.
  if (paused === "true") return { kind: "paused" };
  return target ? { kind: "relay", target } : { kind: "normal" };
}

function relayTarget(environment: Environment): URL | null {
  const value = environment("SHERLOCK_RELAY_URL")?.trim();
  if (!value) return null;
  const url = URL.parse(value);
  if (
    !url || url.protocol !== "https:" || url.username || url.password ||
    url.pathname !== "/" || url.search || url.hash
  ) {
    throw new Error("SHERLOCK_RELAY_URL must be one HTTPS origin");
  }
  const own = URL.parse(environment("SUPABASE_URL") ?? "");
  if (url.hostname === own?.hostname || /\.supabase\.co$/.test(url.hostname)) {
    throw new Error("SHERLOCK_RELAY_URL must not point back at Supabase");
  }
  return url;
}

// Takes in what is left of a request body and drops it. Answering while the
// client is still sending closes the connection, and the collector then sees a
// broken pipe instead of the answer.
export async function discardBody(
  request: Request,
  timeoutMs?: number,
): Promise<void> {
  if (!request.body || request.body.locked) return;
  try {
    await request.body.pipeTo(new WritableStream(), {
      signal: timeoutMs === undefined
        ? undefined
        : AbortSignal.timeout(timeoutMs),
    });
  } catch {
    // The client went away or is too slow; the answer may not reach it.
  }
}

// Why there is no answer from the target. The caller turns "too_large" into
// its own 413 and the others into a retryable 503.
export type RelayFailure = "too_large" | "loop" | "timeout" | "unavailable";

export interface RelayOptions {
  target: URL;
  functionName: string;
  // Names of the request headers the function reads.
  requestHeaders: readonly string[];
  extraHeaders?: Record<string, string>;
  timeoutMs: number;
  maxBodyBytes: number;
  fetcher?: typeof fetch;
}

// Sends the request on once and returns the target's status, body and content
// type. The request body is streamed, so it is never held in memory whole.
// That also means a large upload whose target is down may end as a broken
// pipe instead of the 503; collectors keep the batch and retry it either way.
export async function relay(
  request: Request,
  {
    target,
    functionName,
    requestHeaders,
    extraHeaders = {},
    timeoutMs,
    maxBodyBytes,
    fetcher = fetch,
  }: RelayOptions,
): Promise<Response | RelayFailure> {
  const startedAt = performance.now();
  let stopSending = () => {};
  let sending: Promise<void> = Promise.resolve();
  let tooLarge = false;
  try {
    if (request.headers.has(RELAYED_HEADER)) {
      console.error("relay refused a request that was already relayed");
      return "loop";
    }
    // HTTP never delivers more than the declared length, so it is the size.
    const declaredBytes = request.headers.get("content-length");
    if (Number(declaredBytes) > maxBodyBytes) return "too_large";
    const headers = new Headers(extraHeaders);
    headers.set(RELAYED_HEADER, "1");
    for (const name of requestHeaders) {
      const value = request.headers.get(name);
      if (value !== null) headers.set(name, value);
    }
    let body: ReadableStream<Uint8Array> | null = request.body;
    // Counting takes every chunk through JavaScript: six 22 MiB uploads at
    // once then used 170 MiB, against 11 MiB for a body passed on directly.
    // Only a body of undeclared size needs it, and collectors declare theirs.
    if (body && declaredBytes === null) {
      let total = 0;
      const counted = new TransformStream<Uint8Array, Uint8Array>({
        start(controller) {
          // Ends the pipe below even when a failed fetch left its body
          // unread, which would otherwise block the pipe for ever.
          stopSending = () => controller.error(new Error("relay ended"));
        },
        transform(chunk, controller) {
          total += chunk.byteLength;
          if (total > maxBodyBytes) {
            tooLarge = true;
            throw new Error("request body is too large");
          }
          controller.enqueue(chunk);
        },
      });
      // Not cancelled on failure: discardBody still has to read the rest.
      sending = body.pipeTo(counted.writable, {
        preventCancel: true,
      }).catch(() => undefined);
      body = counted.readable;
    }
    const response = await fetcher(
      new URL(`/functions/v1/${functionName}`, target),
      {
        method: request.method,
        headers,
        body,
        duplex: "half",
        // Following one could leave the configured host, and a collector that
        // got it would repeat its upload as a GET.
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      } as RequestInit,
    );
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      console.error(`relay target answered ${response.status}`);
      return "unavailable";
    }
    // Held until complete, so a target lost halfway is a clean failure.
    const answer = await response.arrayBuffer();
    const passed = new Headers();
    for (const name of PASSED_RESPONSE_HEADERS) {
      const value = response.headers.get(name);
      if (value !== null) passed.set(name, value);
    }
    return new Response(response.body === null ? null : answer, {
      status: response.status,
      headers: passed,
    });
  } catch (error) {
    if (tooLarge) return "too_large";
    if ((error as { name?: unknown })?.name === "TimeoutError") {
      console.error(`relay target did not answer within ${timeoutMs} ms`);
      return "timeout";
    }
    console.error("relay target could not be reached", error);
    return "unavailable";
  } finally {
    stopSending();
    await sending;
    await discardBody(
      request,
      Math.max(DISCARD_MIN_MS, timeoutMs - (performance.now() - startedAt)),
    );
  }
}
