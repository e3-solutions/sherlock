import { functionMode, RELAYED_HEADER } from "../_shared/relay.ts";
import { MAX_REQUEST_BYTES } from "./contract.ts";
import { handleRequest, REQUEST_DEADLINE_MS } from "./index.ts";

function assert(
  condition: unknown,
  message = "assertion failed",
): asserts condition {
  if (!condition) throw new Error(message);
}

type Settings = Record<string, string | undefined>;

const TARGET = "https://ingest.example.run.app";
const OLD_URL =
  "https://project.supabase.co/functions/v1/sherlock-rollout-ingest";
const RELAY: Settings = {
  SHERLOCK_RELAY_URL: TARGET,
  SUPABASE_URL: "https://project.supabase.co",
  SB_REGION: "ap-south-1",
};
// The codes that make the collector give up on a batch: ARTIFACT_REJECTIONS in
// packages/telemetry-collector/src/sherlock_collector/http.py.
const DEAD_LETTER_STATUSES = [400, 409, 413];

function noBackend(): never {
  throw new Error("the database and Storage must not be touched here");
}

function send(
  settings: Settings,
  fetcher: typeof fetch,
  init: RequestInit = {},
  requestDeadlineMs = REQUEST_DEADLINE_MS,
): Promise<Response> {
  return handleRequest(
    new Request(OLD_URL, { method: "POST", body: "{}", ...init }),
    {
      environment: (name) => settings[name],
      backendFactory: noBackend as never,
      fetcher,
      requestDeadlineMs,
    },
  );
}

const noFetch = (() => {
  throw new Error("nothing may be called here");
}) as typeof fetch;

async function expectRetryable(
  response: Response,
  code: string,
  status = 503,
): Promise<void> {
  assert(response.status === status, `status ${response.status}`);
  assert(!DEAD_LETTER_STATUSES.includes(response.status));
  const body = await response.json();
  assert(body.error.code === code, `code ${body.error.code}`);
}

Deno.test("the mode is normal unless configured, and paused wins over relay", () => {
  const kind = (settings: Settings) =>
    functionMode((name) => settings[name]).kind;
  assert(kind({}) === "normal");
  assert(kind({ SHERLOCK_PAUSED: "", SHERLOCK_RELAY_URL: "" }) === "normal");
  assert(kind({ SHERLOCK_PAUSED: "false" }) === "normal");
  assert(kind({ SHERLOCK_PAUSED: "true" }) === "paused");
  assert(kind(RELAY) === "relay");
  assert(kind({ ...RELAY, SHERLOCK_RELAY_URL: `${TARGET}/` }) === "relay");
  assert(kind({ ...RELAY, SHERLOCK_PAUSED: "true" }) === "paused");
});

Deno.test("a setting that is not understood never reaches the database", async () => {
  for (
    const settings of [
      { SHERLOCK_PAUSED: "yes" },
      { SHERLOCK_RELAY_URL: "http://ingest.example.run.app" },
      { SHERLOCK_RELAY_URL: "ingest.example.run.app" },
      { SHERLOCK_RELAY_URL: `${TARGET}/functions/v1` },
      { SHERLOCK_RELAY_URL: `${TARGET}?a=b` },
      { SHERLOCK_RELAY_URL: "https://user:relay-secret@ingest.example" },
      { SHERLOCK_RELAY_URL: `${TARGET},https://other.example` },
      { SHERLOCK_RELAY_URL: "https://project.supabase.co" },
      { SHERLOCK_RELAY_URL: "https://another.supabase.co" },
      {
        SHERLOCK_RELAY_URL: "https://functions.example",
        SUPABASE_URL: "https://functions.example",
      },
    ]
  ) {
    const response = await send(settings, noFetch);
    assert(!(await response.clone().text()).includes("relay-secret"));
    await expectRetryable(response, "invalid_configuration", 500);
  }
});

Deno.test("relay passes the request on and the answer back unchanged", async () => {
  for (
    const [status, body, type] of [
      [200, '{"status": "committed"}', "application/json"],
      [409, '{"error":{"code":"range_overlap"}}', "application/json"],
      [503, '{"error":{"code":"ingest_busy"}}', "application/json"],
      [404, "<html>not found</html>", "text/html; charset=UTF-8"],
    ] as const
  ) {
    let call: { url: string; init: RequestInit; body: string } | null = null;
    const response = await send(
      RELAY,
      (async (url: URL, init: RequestInit) => {
        const sent = await new Response(init.body).text();
        call = { url: String(url), init, body: sent };
        return new Response(body, {
          status,
          headers: { "Content-Type": type, "Retry-After": "5", "X-Other": "1" },
        });
      }) as typeof fetch,
      {
        body: '{"any": "bytes é"}',
        headers: {
          "Content-Type": "application/json",
          "User-Agent": "sherlock-telemetry-collector/0.1.0",
          "X-Sherlock-Workload-Class": "backfill",
          Authorization: "Bearer not-ours",
        },
      },
    );
    assert(response.status === status);
    assert(await response.text() === body);
    assert(response.headers.get("content-type") === type);
    assert(response.headers.get("retry-after") === "5");
    assert(!response.headers.has("x-other"));

    const { url, init, body: sent } = call!;
    assert(url === `${TARGET}/functions/v1/sherlock-rollout-ingest`, url);
    assert(init.method === "POST" && init.redirect === "manual");
    assert(sent === '{"any": "bytes é"}');
    const headers = new Headers(init.headers);
    assert(headers.get("x-sherlock-workload-class") === "backfill");
    assert(headers.get("content-type") === "application/json");
    assert(headers.get(RELAYED_HEADER) === "1");
    assert(!headers.has("authorization"));
    // The new service must answer before the relay gives up on it.
    assert(headers.has("x-sherlock-forwarded-from"));
    const deadline = Number(headers.get("x-sherlock-deadline-ms"));
    assert(deadline === REQUEST_DEADLINE_MS - 1_000, `deadline ${deadline}`);
  }
});

Deno.test("relay refuses a request that was already relayed", async () => {
  await expectRetryable(
    await send(RELAY, noFetch, { headers: { [RELAYED_HEADER]: "1" } }),
    "relay_loop",
  );
});

Deno.test("an unreachable, redirecting or broken target is retryable", async () => {
  const broken = () =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"error":{"code":'));
          controller.error(new TypeError("connection closed"));
        },
      }),
      { status: 409 },
    );
  for (
    const answer of [
      () => Promise.reject(new TypeError("connection refused")),
      () => Promise.resolve(Response.redirect("https://other.example", 307)),
      () => Promise.resolve(Response.redirect("https://other.example", 302)),
      () => Promise.resolve(broken()),
    ]
  ) {
    const response = await send(RELAY, answer as typeof fetch);
    assert(response.headers.get("retry-after") === "5");
    await expectRetryable(response, "relay_unavailable");
  }
});

Deno.test("a target that hangs is given up on in time and is retryable", async () => {
  const startedAt = performance.now();
  const response = await send(
    RELAY,
    ((_url: URL, init: RequestInit) =>
      new Promise((_, reject) =>
        init.signal!.addEventListener(
          "abort",
          () => reject(init.signal!.reason),
        )
      )) as typeof fetch,
    {},
    3_000,
  );
  await expectRetryable(response, "relay_timeout");
  const elapsed = performance.now() - startedAt;
  assert(elapsed >= 2_900 && elapsed < 4_500, `answered after ${elapsed} ms`);
});

function countedBody(totalBytes: number, chunkBytes = 64 * 1024) {
  let made = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (made >= totalBytes) return controller.close();
      const size = Math.min(chunkBytes, totalBytes - made);
      made += size;
      controller.enqueue(new Uint8Array(size));
    },
  });
  return { body, made: () => made };
}

Deno.test("a 24 MiB body is streamed, not held", async () => {
  for (
    const headers of [
      {},
      { "Content-Length": String(MAX_REQUEST_BYTES) },
    ] as Record<string, string>[]
  ) {
    const source = countedBody(MAX_REQUEST_BYTES);
    let received = 0;
    let mostHeld = 0;
    const response = await send(
      RELAY,
      (async (_url: URL, init: RequestInit) => {
        for await (const chunk of init.body as ReadableStream<Uint8Array>) {
          received += chunk.byteLength;
          mostHeld = Math.max(mostHeld, source.made() - received);
        }
        return new Response("{}");
      }) as typeof fetch,
      { body: source.body, headers },
    );
    assert(response.status === 200);
    assert(received === MAX_REQUEST_BYTES, `received ${received}`);
    assert(mostHeld <= 512 * 1024, `held ${mostHeld} bytes`);
  }
});

Deno.test("relay gives the usual 413 above the limit, with or without a length", async () => {
  const drain = (async (_url: URL, init: RequestInit) => {
    await new Response(init.body).arrayBuffer();
    return new Response("{}");
  }) as typeof fetch;
  for (
    const headers of [
      {},
      { "Content-Length": String(MAX_REQUEST_BYTES + 1) },
    ] as Record<string, string>[]
  ) {
    const source = countedBody(MAX_REQUEST_BYTES + 1);
    const response = await send(
      RELAY,
      headers["Content-Length"] ? noFetch : drain,
      { body: source.body, headers },
    );
    assert(response.status === 413);
    assert((await response.json()).error.code === "payload_too_large");
  }
});

Deno.test("the rest of the body is taken in before a failure is answered", async () => {
  const total = 2 * 1024 * 1024;
  for (const settings of [RELAY, { SHERLOCK_PAUSED: "true" }]) {
    const source = countedBody(total);
    const response = await send(
      settings,
      (() => Promise.reject(new TypeError("refused"))) as typeof fetch,
      { body: source.body },
    );
    assert(response.status === 503);
    assert(source.made() === total, `took in ${source.made()} bytes`);
  }
});

Deno.test("paused answers uploads and exclusions with a retryable 503", async () => {
  for (const body of ["{}", '{"op":"exclusions"}', "not json"]) {
    const response = await send(
      { ...RELAY, SHERLOCK_PAUSED: "true" },
      noFetch,
      { body },
    );
    assert(response.headers.get("retry-after") === "5");
    assert(response.headers.get("cache-control") === "no-store");
    await expectRetryable(response, "ingest_paused");
  }
});
