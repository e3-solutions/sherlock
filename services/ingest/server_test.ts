import type { ActivityQuery } from "../../supabase/functions/sherlock-collector-activity/index.ts";
import { MAX_REQUEST_BYTES } from "../../supabase/functions/sherlock-rollout-ingest/contract.ts";
import { readActivityFromPostgres } from "./activity.ts";
import { functionHandlers, route } from "./server.ts";

function assert(
  condition: unknown,
  message = "assertion failed",
): asserts condition {
  if (!condition) throw new Error(message);
}

const BASE = "https://service.example";
const INGEST = `${BASE}/functions/v1/sherlock-rollout-ingest`;
const ACTIVITY = `${BASE}/functions/v1/sherlock-collector-activity`;
const SETTINGS: Record<string, string> = {
  SHERLOCK_INGEST_DATABASE_URL:
    "postgresql://ingest:db-secret@127.0.0.1:1/postgres",
  SHERLOCK_RAW_STORAGE: "gcs",
  SHERLOCK_RAW_GCS_BUCKET: "raw-bucket",
  SHERLOCK_E3_WORKSPACE_ID: "00000000-0000-4000-8000-000000000001",
  SHERLOCK_SIXTYFOUR_WORKSPACE_ID: "00000000-0000-4000-8000-000000000002",
  // SHA-256 of "caller-token".
  SHERLOCK_COLLECTOR_ACTIVITY_TOKEN_SHA256:
    "42759dabeaa13003b4a08844d414105fbbe66726b223dccb182613678f2c0d1a",
};
const service = route(functionHandlers((name) => SETTINGS[name]));

async function answer(
  response: Response,
): Promise<{ status: number; body: string }> {
  return { status: response.status, body: await response.text() };
}

Deno.test("health answers without touching the database", async () => {
  const response = await service(new Request(`${BASE}/health`));
  assert(response.status === 200);
  assert(response.headers.get("cache-control") === "no-store");
  assert((await response.json()).status === "ok");
});

Deno.test("requests reach the named function whatever follows the name", async () => {
  const seen: string[] = [];
  const named = (name: string) => (request: Request) => {
    seen.push(`${name} ${request.method}`);
    return Promise.resolve(new Response(name));
  };
  const router = route({ one: named("one"), two: named("two") });
  for (
    const [method, path] of [
      ["POST", "/functions/v1/one"],
      ["POST", "/functions/v1/one/"],
      ["GET", "/functions/v1/two/below?forceFunctionRegion=us-east-1"],
      ["OPTIONS", "/functions/v1/two"],
    ]
  ) {
    assert((await router(new Request(BASE + path, { method }))).status === 200);
  }
  assert(seen.join() === "one POST,one POST,two GET,two OPTIONS", seen.join());
  for (
    const path of [
      "/",
      "/functions/v1/",
      "/functions/v1/three",
      "/functions/v1/one-more",
      "/functions/v1/toString",
      "/one",
    ]
  ) {
    const response = await router(new Request(BASE + path, { method: "POST" }));
    assert(response.status === 404, `${path} answered ${response.status}`);
    assert((await response.json()).code === "NOT_FOUND");
  }
  assert(seen.length === 4);
});

Deno.test("ingest needs no credentials and keeps its own answers", async () => {
  // The Supabase gateway checks no token for this function, and the
  // collector sends none.
  const get = await answer(await service(new Request(INGEST)));
  assert(get.status === 405);
  assert(get.body === '{"error":{"code":"method_not_allowed"}}', get.body);

  const invalid = await service(
    new Request(INGEST, {
      method: "POST",
      body: "not json",
      headers: { Authorization: "Bearer ignored", apikey: "ignored" },
    }),
  );
  assert(invalid.headers.get("cache-control") === "no-store");
  const { status, body } = await answer(invalid);
  assert(status === 400);
  assert(
    body ===
      '{"error":{"code":"invalid_request","message":"request body must be JSON"}}',
    body,
  );

  // The collector only gives up on a 413 that carries this code, and only
  // reads it if the service took in the whole body first.
  const request = new Request(INGEST, {
    method: "POST",
    body: new Uint8Array(MAX_REQUEST_BYTES + 1),
    headers: { "Content-Length": String(MAX_REQUEST_BYTES + 1) },
  });
  const large = await service(request);
  assert(large.status === 413);
  assert((await large.json()).error.code === "payload_too_large");
  assert(request.bodyUsed, "the body must be read before answering");
});

Deno.test("activity still needs its own token", async () => {
  const ask = async (token: string) =>
    await answer(
      await service(
        new Request(ACTIVITY, {
          method: "POST",
          headers: { "x-capture-alerts-token": token },
          body: "{}",
        }),
      ),
    );
  const wrong = await ask("wrong");
  assert(wrong.status === 401 && wrong.body === '{"error":"token"}');
  const right = await ask("caller-token");
  assert(right.status === 400 && right.body === '{"error":"invalid_request"}');
  assert((await service(new Request(ACTIVITY))).status === 405);
});

Deno.test("a missing or invalid setting stops the start without printing it", () => {
  for (
    const [name, value] of [
      ["SHERLOCK_INGEST_DATABASE_URL", undefined],
      [
        "SHERLOCK_INGEST_DATABASE_URL",
        "postgresql://postgres:db-secret@db.project.supabase.co:5432/postgres",
      ],
      ["SHERLOCK_INGEST_DATABASE_POOL_MAX", "0"],
      ["SHERLOCK_INGEST_MEMORY_BUDGET_MIB", "8"],
      ["SHERLOCK_RAW_STORAGE", "s3"],
      // Here it would send every request in a circle.
      ["SHERLOCK_RELAY_URL", "https://other.example"],
      ["SHERLOCK_PAUSED", "yes"],
      ["SHERLOCK_RAW_STORAGE", undefined],
      ["SHERLOCK_RAW_GCS_BUCKET", undefined],
      ["SHERLOCK_E3_WORKSPACE_ID", "not-a-uuid"],
      ["SHERLOCK_COLLECTOR_ACTIVITY_TOKEN_SHA256", undefined],
    ]
  ) {
    let thrown: unknown;
    try {
      functionHandlers((key) => key === name ? value : SETTINGS[key]);
    } catch (error) {
      thrown = error;
    }
    assert(thrown instanceof Error, `${name}=${value} must be refused`);
    assert(!thrown.message.includes("db-secret"));
  }
});

Deno.test("the service can start paused and still answers health", async () => {
  const paused = route(
    functionHandlers((name) =>
      name === "SHERLOCK_PAUSED" ? "true" : SETTINGS[name]
    ),
  );
  assert((await paused(new Request(`${BASE}/health`))).status === 200);
  const upload = await paused(
    new Request(INGEST, { method: "POST", body: "{}" }),
  );
  assert(upload.status === 503);
  assert((await upload.json()).error.code === "ingest_paused");
  const activity = await paused(
    new Request(ACTIVITY, { method: "POST", body: "{}" }),
  );
  assert(activity.status === 503);
});

const QUERY: ActivityQuery = {
  since: "2026-11-01T00:00:00.000Z",
  session_ids: [
    "019a0000-0000-7000-8000-000000000001",
    "019a0000-0000-7000-8000-000000000002",
  ],
};

function fakeDatabase(result: () => Promise<unknown>) {
  const statements: [string, unknown[] | undefined][] = [];
  let ended = 0;
  const connect = (() => ({
    begin: (work: (tx: unknown) => Promise<unknown>) =>
      work({
        unsafe: (sql: string, parameters?: unknown[]) => {
          statements.push([sql, parameters]);
          return parameters ? result() : Promise.resolve([]);
        },
      }),
    end: () => {
      ended += 1;
      return Promise.resolve();
    },
  })) as never;
  return { connect, statements, ended: () => ended };
}

Deno.test("activity reads the database function with bound parameters", async () => {
  const activity = { collectors: [], sessions: {} };
  const database = fakeDatabase(() => Promise.resolve([{ activity }]));
  assert(
    await readActivityFromPostgres("postgresql://unused", QUERY, database) ===
      activity,
  );
  const [[limit], [sql, parameters]] = database.statements;
  assert(limit === "set local statement_timeout = '8s'");
  assert(sql.includes("public.sherlock_collector_activity("));
  assert(
    JSON.stringify(parameters) ===
      JSON.stringify([QUERY.since, `{${QUERY.session_ids.join(",")}}`]),
  );
  assert(database.ended() === 1, "the client must be closed");
});

Deno.test("a failed or stuck activity read rejects and closes its client", async () => {
  for (
    const result of [
      () => Promise.reject(new Error("permission denied")),
      () => new Promise<never>(() => {}),
    ]
  ) {
    const database = fakeDatabase(result);
    let rejected = false;
    await readActivityFromPostgres("postgresql://unused", QUERY, {
      connect: database.connect,
      deadlineMs: 20,
    }).catch(() => rejected = true);
    assert(rejected && database.ended() === 1);
  }
});
