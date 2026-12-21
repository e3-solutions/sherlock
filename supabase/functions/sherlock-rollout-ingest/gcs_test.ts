import { IngestError, sha256Hex } from "./contract.ts";
import {
  AccessTokenError,
  configuredGcsBucket,
  gcsObjectUrl,
  MetadataAccessTokens,
  TOKEN_REFRESH_MARGIN_MS,
} from "./gcs.ts";
import { ingestDatabasePoolMax, ingestStorage } from "./index.ts";
import {
  GcsImmutableStorage,
  STORAGE_ATTEMPTS,
  STORAGE_COMMIT_RESERVE_MS,
  STORAGE_MIN_ATTEMPT_MS,
  SupabaseImmutableStorage,
} from "./storage.ts";

function assert(
  condition: unknown,
  message = "assertion failed",
): asserts condition {
  if (!condition) throw new Error(message);
}

type Fetcher = typeof fetch;

const PATH =
  "workspaces/w/collectors/team-a/rollout/s t/generations/0-g/0-4-abc.jsonl.gz";
const URL_OF_PATH =
  "https://storage.googleapis.com/raw-bucket/workspaces/w/collectors/team-a/rollout/s%20t/generations/0-g/0-4-abc.jsonl.gz";
const bytes = new Uint8Array([1, 2, 3, 4]);

// Enough of the metadata server and of GCS's XML API to test the contract:
// the precondition, ranges, 404 and 416.
class FakeGcs {
  readonly objects = new Map<string, Uint8Array>();
  readonly calls: { method: string; url: string; headers: Headers }[] = [];
  // Answers a Storage call instead of the fake, or returns null to let it run.
  intercept: (method: string, call: number) => Response | Error | null = () =>
    null;
  tokenRequests = 0;

  get methods(): string {
    return this.calls.map((call) => call.method).join(",");
  }

  readonly fetch: Fetcher = (request, init) => {
    const url = String(request);
    const headers = new Headers(init?.headers);
    assert(init?.signal instanceof AbortSignal, "every call needs a limit");
    if (url.startsWith("http://metadata.google.internal/")) {
      assert(headers.get("metadata-flavor") === "Google");
      this.tokenRequests += 1;
      return Promise.resolve(Response.json({
        access_token: `token-${this.tokenRequests}`,
        expires_in: 3_600,
        token_type: "Bearer",
      }));
    }
    const method = init?.method ?? "GET";
    this.calls.push({ method, url, headers });
    assert(headers.get("authorization")?.startsWith("Bearer token-"));
    const answer = this.intercept(method, this.calls.length);
    if (answer instanceof Error) return Promise.reject(answer);
    if (answer) return Promise.resolve(answer);
    const existing = this.objects.get(url);
    if (method === "PUT") {
      assert(headers.get("x-goog-if-generation-match") === "0");
      if (existing) {
        return Promise.resolve(
          new Response("<Code>PreconditionFailed</Code>", { status: 412 }),
        );
      }
      this.objects.set(url, new Uint8Array(init!.body as Uint8Array));
      return Promise.resolve(new Response(null, { status: 200 }));
    }
    if (!existing) {
      return Promise.resolve(
        new Response("<Code>NoSuchKey</Code>", { status: 404 }),
      );
    }
    const end = Number(/^bytes=0-(\d+)$/.exec(headers.get("range")!)![1]);
    if (existing.byteLength === 0) {
      return Promise.resolve(new Response("", { status: 416 }));
    }
    const part = existing.slice(0, end + 1);
    return Promise.resolve(
      new Response(part, {
        status: 206,
        headers: { "Content-Length": String(part.byteLength) },
      }),
    );
  };

  storage(): GcsImmutableStorage {
    return new GcsImmutableStorage("raw-bucket", this.fetch);
  }

  async ensure(content = bytes, remainingMs = 18_000): Promise<void> {
    await this.storage().ensure(
      PATH,
      content,
      await sha256Hex(content),
      () => remainingMs,
    );
  }
}

async function expectError(
  work: Promise<unknown>,
  code: string,
  status: number,
): Promise<IngestError> {
  try {
    await work;
  } catch (error) {
    assert(error instanceof IngestError, `received ${error}`);
    assert(error.code === code, `received ${error.code}`);
    assert(error.status === status, `received ${error.status}`);
    return error;
  }
  throw new Error(`${code} should be thrown`);
}

Deno.test("GCS stores a new object once under the same path", async () => {
  const gcs = new FakeGcs();
  await gcs.ensure();
  assert(gcs.methods === "PUT", gcs.methods);
  const [{ url, headers }] = gcs.calls;
  assert(url === URL_OF_PATH, url);
  assert(headers.get("content-type") === "application/gzip");
  assert(gcs.objects.get(URL_OF_PATH)!.join() === bytes.join());
});

Deno.test("GCS accepts an existing object with the same bytes", async () => {
  const gcs = new FakeGcs();
  await gcs.ensure();
  await gcs.ensure();
  assert(gcs.methods === "PUT,PUT,GET", gcs.methods);
  assert(gcs.calls[2].headers.get("range") === "bytes=0-4");
});

Deno.test("GCS refuses an existing object with other bytes and keeps it", async () => {
  for (
    const other of [[4, 3, 2, 1], [1, 2, 3], [1, 2, 3, 4, 5], []]
  ) {
    const gcs = new FakeGcs();
    gcs.objects.set(URL_OF_PATH, new Uint8Array(other));
    await expectError(gcs.ensure(), "storage_integrity_conflict", 409);
    assert(gcs.objects.get(URL_OF_PATH)!.join() === other.join());
  }
});

Deno.test("GCS retries a connection failure, 429 or 5xx once", async () => {
  for (
    const first of [
      () => new TypeError("error sending request"),
      () => new Response("slow down", { status: 429 }),
      () => new Response("backend error", { status: 503 }),
    ]
  ) {
    const gcs = new FakeGcs();
    gcs.intercept = (_method, call) => call === 1 ? first() : null;
    await gcs.ensure();
    assert(gcs.methods === "PUT,PUT", gcs.methods);
  }
  const down = new FakeGcs();
  down.intercept = () => new Response("backend error", { status: 503 });
  await expectError(down.ensure(), "storage_unavailable", 503);
  assert(down.calls.length === STORAGE_ATTEMPTS);
});

Deno.test("GCS verifies after a failed upload that did store", async () => {
  const gcs = new FakeGcs();
  gcs.intercept = (_method, call) => {
    if (call !== 1) return null;
    gcs.objects.set(URL_OF_PATH, bytes);
    return new Response("backend error", { status: 502 });
  };
  await gcs.ensure();
  assert(gcs.methods === "PUT,PUT,GET", gcs.methods);
});

Deno.test("a timed-out GCS upload is not written a second time", async () => {
  const gcs = new FakeGcs();
  gcs.intercept = () => new DOMException("timed out", "TimeoutError");
  await expectError(gcs.ensure(), "storage_unavailable", 503);
  assert(gcs.methods === "PUT", gcs.methods);
});

Deno.test("no GCS call starts without time for it and the commit", async () => {
  const gcs = new FakeGcs();
  await expectError(
    gcs.ensure(bytes, STORAGE_COMMIT_RESERVE_MS + STORAGE_MIN_ATTEMPT_MS - 1),
    "storage_unavailable",
    503,
  );
  assert(gcs.calls.length === 0 && gcs.tokenRequests === 0);
});

Deno.test("a GCS object that cannot be read back answers 503", async () => {
  const gcs = new FakeGcs();
  gcs.objects.set(URL_OF_PATH, bytes);
  gcs.intercept = (method) =>
    method === "GET" ? new Response("backend error", { status: 503 }) : null;
  await expectError(gcs.ensure(), "storage_verify_failed", 503);
});

Deno.test("a GCS 403 is a replay when the bytes exist, else an upload failure", async () => {
  const denied = (method: string) =>
    method === "PUT" ? new Response("AccessDenied", { status: 403 }) : null;
  const replay = new FakeGcs();
  replay.objects.set(URL_OF_PATH, bytes);
  replay.intercept = denied;
  await replay.ensure();

  const conflict = new FakeGcs();
  conflict.objects.set(URL_OF_PATH, new Uint8Array([4, 3, 2, 1]));
  conflict.intercept = denied;
  await expectError(conflict.ensure(), "storage_integrity_conflict", 409);

  const missing = new FakeGcs();
  missing.intercept = denied;
  const error = await expectError(
    missing.ensure(),
    "storage_upload_failed",
    500,
  );
  assert(error.message.includes("403"), error.message);
});

Deno.test("GCS asks for a new token after a 401", async () => {
  const gcs = new FakeGcs();
  gcs.intercept = (_method, call) =>
    call === 1 ? new Response("", { status: 401 }) : null;
  const storage = gcs.storage();
  const sha = await sha256Hex(bytes);
  await expectError(
    storage.ensure(PATH, bytes, sha, () => 18_000),
    "storage_upload_failed",
    500,
  );
  await storage.ensure(PATH, bytes, sha, () => 18_000);
  assert(gcs.calls[1].headers.get("authorization") === "Bearer token-2");
});

Deno.test("an unreachable metadata server is retried and answers 503", async () => {
  let requests = 0;
  const fetcher: Fetcher = () => {
    requests += 1;
    return Promise.resolve(new Response("secret detail", { status: 500 }));
  };
  const error = await expectError(
    new GcsImmutableStorage("raw-bucket", fetcher)
      .ensure(PATH, bytes, await sha256Hex(bytes), () => 18_000),
    "storage_unavailable",
    503,
  );
  assert(requests === STORAGE_ATTEMPTS, `made ${requests} requests`);
  assert(!error.message.includes("secret detail"));
});

const signal = () => AbortSignal.timeout(5_000);

Deno.test("a token is shared, cached and renewed near its expiry", async () => {
  const gcs = new FakeGcs();
  let now = 0;
  const tokens = new MetadataAccessTokens(gcs.fetch, () => now);
  const first = await Promise.all([1, 2, 3].map(() => tokens.get(signal())));
  assert(first.join() === "token-1,token-1,token-1");
  now = 3_600_000 - TOKEN_REFRESH_MARGIN_MS - 1;
  assert(await tokens.get(signal()) === "token-1");
  assert(Number(gcs.tokenRequests) === 1);
  now += 1;
  assert(await tokens.get(signal()) === "token-2");
  assert(Number(gcs.tokenRequests) === 2);
});

Deno.test("a failed renewal keeps the old token until it expires", async () => {
  let now = 0;
  let up = true;
  const gcs = new FakeGcs();
  const tokens = new MetadataAccessTokens(
    (request, init) =>
      up
        ? gcs.fetch(request, init)
        : Promise.reject(new TypeError("no route to host")),
    () => now,
  );
  await tokens.get(signal());
  up = false;
  now = 3_600_000 - 1;
  assert(await tokens.get(signal()) === "token-1");
  now = 3_600_000;
  let thrown: unknown;
  await tokens.get(signal()).catch((error) => thrown = error);
  assert(thrown instanceof AccessTokenError);
});

Deno.test("one caller out of time does not cancel a shared token request", async () => {
  let answer: (response: Response) => void = () => {};
  const tokens = new MetadataAccessTokens(() =>
    new Promise((resolve) => answer = resolve)
  );
  const late = new AbortController();
  const abandoned = tokens.get(late.signal);
  const waiting = tokens.get(signal());
  late.abort(new DOMException("timed out", "TimeoutError"));
  let thrown: unknown;
  await abandoned.catch((error) => thrown = error);
  assert(thrown instanceof DOMException && thrown.name === "TimeoutError");
  answer(Response.json({ access_token: "token", expires_in: 3_600 }));
  assert(await waiting === "token");
});

Deno.test("raw storage stays on Supabase unless GCS is configured", async () => {
  const read = (values: Record<string, string | undefined>) => (name: string) =>
    values[name];
  const supabase = {
    SUPABASE_URL: "https://example.supabase.co",
    SUPABASE_SERVICE_ROLE_KEY: "key",
  };
  for (const backend of [{}, { SHERLOCK_RAW_STORAGE: "supabase" }]) {
    assert(configuredGcsBucket(read(backend)) === null);
    assert(
      ingestStorage(read({ ...supabase, ...backend })) instanceof
        SupabaseImmutableStorage,
    );
  }
  assert(
    ingestStorage(read({
      SHERLOCK_RAW_STORAGE: "gcs",
      SHERLOCK_RAW_GCS_BUCKET: "raw-bucket",
    })) instanceof GcsImmutableStorage,
    "GCS must not need any Supabase setting",
  );
  for (
    const invalid of [
      { SHERLOCK_RAW_STORAGE: "s3" },
      { SHERLOCK_RAW_STORAGE: "gcs" },
      { SHERLOCK_RAW_STORAGE: "gcs", SHERLOCK_RAW_GCS_BUCKET: "a/../b" },
    ]
  ) {
    await expectError(
      Promise.resolve().then(() => configuredGcsBucket(read(invalid))),
      "invalid_configuration",
      500,
    );
  }
  assert(
    gcsObjectUrl("raw-bucket", "a b/c") ===
      `${URL_OF_PATH.split("/workspaces")[0]}/a%20b/c`,
  );
});

Deno.test("the ingest database pool stays at one client unless configured", async () => {
  assert(ingestDatabasePoolMax(() => undefined) === 1);
  assert(ingestDatabasePoolMax(() => "8") === 8);
  for (const invalid of ["0", "-1", "1.5", "many", "51"]) {
    await expectError(
      Promise.resolve().then(() => ingestDatabasePoolMax(() => invalid)),
      "invalid_configuration",
      500,
    );
  }
});
