import {
  admissionAvailable,
  alternateLane,
  capacityRetryMilliseconds,
  chooseLane,
  chooseOverloadJobKind,
  claimNormalJob,
  claimOverloadJob,
  DatabaseRecoveryCircuit,
  databaseRetryMilliseconds,
  enqueueReductionTargets,
  handoffOverlapConnectionBudget,
  isCapacityError,
  isRetryableDatabaseError,
  loadConfig,
  maintenanceSampleDue,
  rawStorage,
  retryDelaySeconds,
  startWorkerProgressWatchdog,
  stopGithubSync,
  superviseWorker,
  updateOverloadState,
  type WorkerConfig,
  workerConnectionBudget,
  workerPoolSpecifications,
  WorkerProgressWatchdog,
} from "./main.ts";
import { normalizationStatementTimeout } from "../../supabase/functions/sherlock-rollout-ingest/normalizer_postgres.ts";
import {
  type BatchManifest,
  CONTRACT_VERSION,
  IngestError,
  sha256Hex,
} from "../../supabase/functions/sherlock-rollout-ingest/contract.ts";
import {
  CLAUDE_NORMALIZER_VERSION,
  CODEX_V4_NORMALIZER_VERSION,
  LEGACY_CODEX_NORMALIZER_VERSION,
  NORMALIZER_VERSION,
  projectBatch,
} from "../../supabase/functions/sherlock-rollout-ingest/normalizer.ts";
import { validateStoredBatch } from "../../supabase/functions/sherlock-rollout-ingest/service.ts";
import {
  type ActivityEvent,
  reduceActivity,
} from "../../supabase/functions/sherlock-activity-reducer/reducer.ts";
import {
  GcsRawStorage,
  normalizationTarget,
  recordLocatorFromRow,
  reduceAffectedSessions,
  resolveSessionCutoffs,
  SESSION_CUTOFFS_SQL,
  SupabaseRawStorage,
} from "./processor.ts";
import {
  createReservedTransactionRunner,
  databaseUrlWithoutApplicationName,
  isReservedConnectionLost,
  withReservedConnection,
} from "./database.ts";
import {
  admissionHeadroomAvailable,
  coalesceReductionTargets,
  PostgresJobQueue,
  type ReductionEnqueueOptions,
  type TelemetryJob,
} from "./queue.ts";
const railwayConfig = await Deno.readTextFile(
  new URL("../../railway.toml", import.meta.url),
);

function assert(
  condition: unknown,
  message = "assertion failed",
): asserts condition {
  if (!condition) throw new Error(message);
}

Deno.test("version-aware workers keep pre-migration jobs on provider v1", () => {
  const codex = { source_provider: "codex" } as BatchManifest;
  const claude = { source_provider: "claude_code" } as BatchManifest;
  assert(normalizationTarget(null, codex) === LEGACY_CODEX_NORMALIZER_VERSION);
  assert(normalizationTarget(null, claude) === CLAUDE_NORMALIZER_VERSION);
  assert(normalizationTarget(NORMALIZER_VERSION, codex) === NORMALIZER_VERSION);
});

const CODEX_FORK_ID = "019a5c5e-7c1d-7d2e-8f3a-4b5c6d7e8f90";

async function codexHookRecord(
  dispatchEventName: string,
  payload: Record<string, unknown>,
  at: string,
): Promise<Record<string, unknown>> {
  const bytes = new TextEncoder().encode(JSON.stringify({
    hook_event_name: dispatchEventName,
    session_id: CODEX_FORK_ID,
    transcript_path: null,
    ...payload,
  }));
  return {
    type: "codex_hook",
    schema_version: "sherlock.codex-hook.v1",
    collector_observed_at: at,
    timestamp: at,
    dispatch_event_name: dispatchEventName,
    payload_sha256: await sha256Hex(bytes),
    payload_base64: btoa(String.fromCharCode(...bytes)),
    native_session_id: CODEX_FORK_ID,
    parent_native_session_id: null,
    session_source: "fork",
    git: { repository_url: null, branch: null },
  };
}

// One observation per stored batch, as the collector writes them.
async function codexHookBatch(
  observation: Record<string, unknown>,
): Promise<{ manifest: BatchManifest; stored: Uint8Array }> {
  const record = new TextEncoder().encode(`${JSON.stringify(observation)}\n`);
  const at = String(observation.timestamp);
  const stored = new Uint8Array(
    await new Response(
      new Blob([record]).stream().pipeThrough(new CompressionStream("gzip")),
    ).arrayBuffer(),
  );
  return {
    stored,
    manifest: {
      contract_version: CONTRACT_VERSION,
      source_provider: "codex",
      source_kind: "hook",
      source_stream_key: `codex-hook-${await sha256Hex(record)}`,
      generation_key: "codex-hook-generation",
      generation_seq: 0,
      start_offset: 0,
      end_offset: record.byteLength,
      source_byte_count: record.byteLength,
      source_sha256: await sha256Hex(record),
      storage_encoding: "gzip",
      stored_byte_count: stored.byteLength,
      stored_sha256: await sha256Hex(stored),
      record_count: 1,
      records: [{
        record_index: 0,
        source_start_offset: 0,
        source_end_offset: record.byteLength,
        record_sha256: await sha256Hex(record),
        native_type: "codex_hook",
        native_payload_type: null,
        occurred_at: at,
        parse_status: "ok",
      }],
      observed_native_session_id: CODEX_FORK_ID,
      observed_parent_native_session_id: null,
      first_occurred_at: at,
      last_occurred_at: at,
      codex_version: "0.56.0",
      source_version: "0.56.0",
      collector_version: "test",
    },
  };
}

Deno.test("Codex hook batches reach the hook projection at the job's version", async () => {
  const { manifest, stored } = await codexHookBatch(
    await codexHookRecord(
      "UserPromptSubmit",
      { turn_id: "turn-1", prompt: "Sanitized side question" },
      "2026-11-05T18:00:01.000000Z",
    ),
  );
  // The worker re-validates the stored batch before it normalizes.
  const source = await validateStoredBatch(manifest, stored);
  for (const requested of [CODEX_V4_NORMALIZER_VERSION, null]) {
    const version = normalizationTarget(requested, manifest);
    const [event] = (await projectBatch(manifest, source, version)).events;
    assert(
      event.event_subtype === "user_message" && event.source_priority === 90 &&
        event.logical_event_key === "message:user:turn-1" &&
        event.error_code === null && event.actor_role === "primary",
      `${version} must use the Codex hook projection`,
    );
  }
});

Deno.test("a fork's prompt and Stop hooks reduce to one closed turn", async () => {
  const sessionId = "00000000-0000-4000-8000-0000000000f1";
  const observations = [
    await codexHookRecord(
      "UserPromptSubmit",
      { turn_id: "turn-1", prompt: "Sanitized side question" },
      "2026-11-05T18:00:00.000000Z",
    ),
    await codexHookRecord(
      "Stop",
      {
        turn_id: "turn-1",
        stop_hook_active: false,
        last_assistant_message: "Sanitized side answer",
      },
      "2026-11-05T18:05:00.000000Z",
    ),
  ];
  const events: ActivityEvent[] = [];
  for (const observation of observations) {
    const { manifest, stored } = await codexHookBatch(observation);
    const source = await validateStoredBatch(manifest, stored);
    const projection = await projectBatch(
      manifest,
      source,
      CODEX_V4_NORMALIZER_VERSION,
    );
    for (const event of projection.events) {
      events.push({
        id: BigInt(events.length + 1),
        workspace_id: "00000000-0000-4000-8000-000000000001",
        session_id: sessionId,
        normalizer_version: CODEX_V4_NORMALIZER_VERSION,
        canonical_scope_key: event.canonical_scope_key,
        logical_event_key: event.logical_event_key,
        source_priority: event.source_priority,
        is_replay: false,
        event_kind: event.event_kind,
        event_subtype: event.event_subtype,
        phase: event.phase,
        actor_role: event.actor_role,
        occurred_at: event.occurred_at,
        observed_at: event.observed_at,
        server_received_at: "2026-11-05T18:06:00.000000Z",
        turn_id: event.turn_id,
        tool_call_id: event.tool_call_id,
        tool_status: event.tool_status,
        message_origin: event.message_origin,
        project_key: event.project_key,
      });
    }
  }
  const turns = reduceActivity(sessionId, events).filter((span) =>
    span.activity_kind === "turn"
  );
  assert(turns.length === 1, "one fork turn");
  const [turn] = turns;
  assert(turn.span_state === "active", "Stop must close the turn");
  assert(turn.timing_basis === "paired_events");
  assert(turn.started_at === "2026-11-05T18:00:00.000000Z");
  assert(turn.ended_at === "2026-11-05T18:05:00.000000Z");
  assert(turn.actor_role === "primary");
  assert(
    turn.end_event_id ===
      events.find((event) => event.event_subtype === "turn_complete")?.id,
  );
});

Deno.test("configuration is bounded and secrets remain required", () => {
  const config = loadConfig({
    SUPABASE_DB_URL: "postgresql://example.invalid/postgres",
    SUPABASE_URL: "https://example.supabase.co",
    SUPABASE_SERVICE_ROLE_KEY: "test-secret",
  });
  assert(config.concurrency === 4);
  assert(config.liveReserved === 3);
  assert(config.normalizeReserved === 3);
  assert(config.controlConnections === 2);
  assert(config.processingConnections === 4);
  assert(config.githubConnections === 0);
  assert(config.dashboardReservedConnections === 8);
  assert(config.processingTimeoutMilliseconds === 90_000);
  assert(config.controlLoopStallMilliseconds === 60_000);
  assert(config.githubWorkspaceIds.length === 0);
  let reserveRejected = false;
  try {
    loadConfig({
      SUPABASE_DB_URL: "postgresql://example.invalid/postgres",
      SUPABASE_URL: "https://example.supabase.co",
      SUPABASE_SERVICE_ROLE_KEY: "test-secret",
      SHERLOCK_WORKER_DASHBOARD_RESERVED_CONNECTIONS: "7",
    });
  } catch {
    reserveRejected = true;
  }
  assert(
    reserveRejected,
    "both dashboards and their replacements must retain eight slots",
  );
  let rejected = false;
  try {
    loadConfig({
      SUPABASE_DB_URL: "postgresql://example.invalid/postgres",
      SUPABASE_URL: "https://example.supabase.co",
      SUPABASE_SERVICE_ROLE_KEY: "test-secret",
      SHERLOCK_WORKER_CONCURRENCY: "2",
      SHERLOCK_WORKER_LIVE_RESERVED: "3",
    });
  } catch {
    rejected = true;
  }
  assert(rejected, "invalid reserved capacity must fail startup");
  for (const [concurrency, liveReserved] of [["1", "1"], ["4", "4"]]) {
    let invalid = false;
    try {
      loadConfig({
        SUPABASE_DB_URL: "postgresql://example.invalid/postgres",
        SUPABASE_URL: "https://example.supabase.co",
        SUPABASE_SERVICE_ROLE_KEY: "test-secret",
        SHERLOCK_WORKER_CONCURRENCY: concurrency,
        SHERLOCK_WORKER_LIVE_RESERVED: liveReserved,
      });
    } catch {
      invalid = true;
    }
    assert(invalid, `${concurrency}/${liveReserved} must be rejected`);
  }
  let watchdogRejected = false;
  try {
    loadConfig({
      SUPABASE_DB_URL: "postgresql://example.invalid/postgres",
      SUPABASE_URL: "https://example.supabase.co",
      SUPABASE_SERVICE_ROLE_KEY: "test-secret",
      SHERLOCK_WORKER_CONTROL_STALL_SECONDS: "29",
    });
  } catch {
    watchdogRejected = true;
  }
  assert(watchdogRejected, "the watchdog must not permit restart thrashing");
});

Deno.test("worker progress watchdog trips once after a bounded stall", () => {
  let now = 10_000;
  const watchdog = new WorkerProgressWatchdog(60_000, () => now);
  const stalls: number[] = [];
  const onStall = (elapsed: number) => stalls.push(elapsed);

  now += 59_999;
  assert(!watchdog.check(onStall));
  watchdog.touch();
  now += 60_000;
  assert(watchdog.check(onStall));
  assert(stalls.length === 1 && stalls[0] === 60_000);
  now += 60_000;
  assert(!watchdog.check(onStall), "a tripped watchdog must fire only once");
  assert(stalls.length === 1);
});

Deno.test("worker progress timer invokes and cancels fatal recovery", () => {
  let now = 0;
  let tick = () => {};
  let canceled = false;
  const stalls: number[] = [];
  const watchdog = new WorkerProgressWatchdog(60_000, () => now);
  const stop = startWorkerProgressWatchdog(
    watchdog,
    5_000,
    (elapsed) => stalls.push(elapsed),
    (callback, milliseconds) => {
      assert(milliseconds === 5_000);
      tick = callback;
      return () => {
        canceled = true;
      };
    },
  );

  now = 60_000;
  tick();
  assert(stalls.length === 1 && stalls[0] === 60_000);
  stop();
  assert(canceled);
});

Deno.test("database admission preserves owned dashboard sessions at the exact boundary", () => {
  const base = {
    max_connections: 18,
    superuser_reserved_connections: 3,
    reserved_connections: 0,
    client_connections: 1,
    worker_connections: 1,
    dashboard_connections: 0,
  };
  assert(
    admissionHeadroomAvailable(base, 8, 7),
    "the full worker overlap must leave both dashboard generations eight slots",
  );
  assert(
    !admissionHeadroomAvailable(
      {
        ...base,
        client_connections: 2,
      },
      8,
      7,
    ),
    "one unrelated client must stop admission before consuming the reserve",
  );
  assert(
    admissionHeadroomAvailable(
      {
        ...base,
        client_connections: 10,
        worker_connections: 6,
        dashboard_connections: 4,
      },
      8,
      7,
    ),
    "owned sessions count while replacement and handoff slots remain reserved",
  );
});

Deno.test("worker database labels override contradictory URL parameters", () => {
  const cleaned = new URL(databaseUrlWithoutApplicationName(
    "postgresql://worker:secret@example.invalid/postgres?sslmode=require&application_name=railway",
  ));
  assert(cleaned.searchParams.get("application_name") === null);
  assert(cleaned.searchParams.get("sslmode") === "require");
  assert(cleaned.username === "worker" && cleaned.password === "secret");
});

Deno.test("GitHub sync requires an explicit workspace allowlist", () => {
  const env = {
    SUPABASE_DB_URL: "postgresql://example.invalid/postgres",
    SUPABASE_URL: "https://example.supabase.co",
    SUPABASE_SERVICE_ROLE_KEY: "test-secret",
    GITHUB_TOKEN: "github-secret",
  };
  for (const value of [undefined, "not-a-uuid"]) {
    let rejected = false;
    try {
      loadConfig({ ...env, SHERLOCK_GITHUB_WORKSPACE_IDS: value });
    } catch {
      rejected = true;
    }
    assert(rejected, "missing or invalid tenant allowlists must fail startup");
  }

  const workspaceId = "00000000-0000-4000-8000-000000000001";
  const config = loadConfig({
    ...env,
    SHERLOCK_GITHUB_WORKSPACE_IDS: `${workspaceId},${workspaceId}`,
  });
  assert(config.githubWorkspaceIds.length === 1);
  assert(config.githubWorkspaceIds[0] === workspaceId);
  assert(config.githubConnections === 1);
  assert(
    workerPoolSpecifications(config).map((pool) => pool.applicationName)
      .join(",") ===
      "sherlock-worker-control,sherlock-worker-github-sync",
    "GitHub sync must have a dedicated pool rather than sharing control",
  );
  assert(workerConnectionBudget(config, "active") === 7);
  assert(handoffOverlapConnectionBudget(config) === 8);
});

Deno.test("shutdown closes the GitHub pool before awaiting blocked sync", async () => {
  const calls: string[] = [];
  let releaseSync: (() => void) | undefined;
  const syncTask = new Promise<void>((resolve) => {
    releaseSync = resolve;
  });
  const queue = {
    close() {
      calls.push("close");
      releaseSync?.();
      return Promise.resolve();
    },
  };
  await stopGithubSync(queue as never, syncTask);
  assert(calls.join(",") === "close");
});

Deno.test("connection pools and overload reservations stay within bounds", () => {
  const config = loadConfig({
    SUPABASE_DB_URL: "postgresql://example.invalid/postgres",
    SUPABASE_URL: "https://example.supabase.co",
    SUPABASE_SERVICE_ROLE_KEY: "test-secret",
  });
  assert(workerConnectionBudget(config, "handoff_wait") === 1);
  assert(workerConnectionBudget(config, "active") === 6);
  assert(handoffOverlapConnectionBudget(config) === 7);
  assert(config.controlConnections - 1 === 1);
  for (
    const invalid of [
      { SHERLOCK_WORKER_CONTROL_CONNECTIONS: "1" },
      { SHERLOCK_WORKER_PROCESSING_CONNECTIONS: "3" },
      { SHERLOCK_WORKER_NORMALIZE_RESERVED: "4" },
      {
        SHERLOCK_WORKER_OVERLOAD_ENTER_SECONDS: "60",
        SHERLOCK_WORKER_OVERLOAD_EXIT_SECONDS: "60",
      },
    ]
  ) {
    let rejected = false;
    try {
      loadConfig({
        SUPABASE_DB_URL: "postgresql://example.invalid/postgres",
        SUPABASE_URL: "https://example.supabase.co",
        SUPABASE_SERVICE_ROLE_KEY: "test-secret",
        ...invalid,
      });
    } catch {
      rejected = true;
    }
    assert(rejected, JSON.stringify(invalid));
  }
});

Deno.test("reserved transactions commit without pool transaction methods", async () => {
  const calls: string[] = [];
  let poolMethodCalls = 0;
  const connection = {
    unsafe(sql: string) {
      calls.push(sql);
      return Promise.resolve([]);
    },
    begin() {
      poolMethodCalls += 1;
      throw new Error("reserved connections do not support begin");
    },
    reserve() {
      poolMethodCalls += 1;
      throw new Error("must not acquire a nested connection");
    },
  };
  const run = createReservedTransactionRunner(connection as never);
  const result = await run(async (tx) => {
    await tx.unsafe("work");
    return 42;
  });
  assert(result === 42);
  assert(calls.join(",") === "begin,work,commit");
  assert(poolMethodCalls === 0);
});

Deno.test("reserved transactions roll back and preserve the work error", async () => {
  const calls: string[] = [];
  const workError = new Error("work failed");
  const connection = {
    unsafe(sql: string) {
      calls.push(sql);
      if (sql === "rollback") {
        return Promise.reject(new Error("rollback also failed"));
      }
      return Promise.resolve([]);
    },
  };
  const run = createReservedTransactionRunner(connection as never);
  let caught: unknown;
  try {
    await run(async (tx) => {
      await tx.unsafe("work");
      throw workError;
    });
  } catch (error) {
    caught = error;
  }
  assert(caught === workError);
  assert(calls.join(",") === "begin,work,rollback");
});

Deno.test("lost reserved connections skip rollback cleanup", async () => {
  const calls: string[] = [];
  const lost = Object.assign(new Error("connection closed"), {
    code: "CONNECTION_CLOSED",
  });
  const connection = {
    unsafe(sql: string) {
      calls.push(sql);
      return sql === "begin" ? Promise.resolve([]) : Promise.reject(lost);
    },
  };
  const run = createReservedTransactionRunner(connection as never);
  let caught: unknown;
  try {
    await run(async () => {
      await connection.unsafe("work");
    });
  } catch (error) {
    caught = error;
  }
  assert(caught === lost);
  assert(isReservedConnectionLost(caught));
  assert(calls.join(",") === "begin,work");
});

Deno.test("lost reservations are not released back into the pool", async () => {
  for (
    const [error, expectedReleases] of [
      [
        Object.assign(new Error("connection closed"), { code: "57P01" }),
        0,
      ],
      [Object.assign(new Error("storage timed out"), { code: "ETIMEDOUT" }), 1],
    ] as const
  ) {
    let releases = 0;
    const connection = { release: () => releases += 1 };
    let caught: unknown;
    try {
      await withReservedConnection(
        { reserve: () => Promise.resolve(connection) } as never,
        performance.now() + 1_000,
        () => Promise.reject(error),
      );
    } catch (caughtError) {
      caught = caughtError;
    }
    assert(caught === error);
    assert(releases === expectedReleases);
  }
});

Deno.test("rollback connection loss overrides a healthy SQL error", async () => {
  const calls: string[] = [];
  const timeout = Object.assign(new Error("statement timeout"), {
    code: "57014",
  });
  const lost = Object.assign(new Error("connection closed during rollback"), {
    code: "CONNECTION_CLOSED",
  });
  const connection = {
    unsafe(sql: string) {
      calls.push(sql);
      return sql === "rollback" ? Promise.reject(lost) : Promise.resolve([]);
    },
  };
  const run = createReservedTransactionRunner(connection as never);
  let caught: unknown;
  try {
    await run(() => Promise.reject(timeout));
  } catch (error) {
    caught = error;
  }
  assert(caught === lost);
  assert(lost.cause === timeout);
  assert(calls.join(",") === "begin,rollback");
});

Deno.test("handoff connection loss invalidates queue ownership", async () => {
  const lost = Object.assign(new Error("connection closed"), {
    code: "CONNECTION_CLOSED",
  });
  const queue = Object.assign(Object.create(PostgresJobQueue.prototype), {
    handoffConnection: {
      unsafe: () => Promise.reject(lost),
    },
  }) as PostgresJobQueue;
  let caught: unknown;
  try {
    await queue.hasAdmissionHeadroom(8, 8);
  } catch (error) {
    caught = error;
  }
  assert(caught === lost);
  assert(!queue.hasHandoff(), "lost advisory-lock ownership must be cleared");
});

Deno.test("reserved transaction BEGIN failure does not issue ROLLBACK", async () => {
  const calls: string[] = [];
  const beginError = new Error("begin failed");
  const run = createReservedTransactionRunner({
    unsafe(sql: string) {
      calls.push(sql);
      return Promise.reject(beginError);
    },
  } as never);
  let caught: unknown;
  try {
    await run(() => Promise.resolve(undefined));
  } catch (error) {
    caught = error;
  }
  assert(caught === beginError);
  assert(calls.join(",") === "begin");
});

Deno.test("reserved transaction COMMIT failure rolls back the same session", async () => {
  const calls: string[] = [];
  const commitError = new Error("commit failed");
  const run = createReservedTransactionRunner({
    unsafe(sql: string) {
      calls.push(sql);
      if (sql === "commit") return Promise.reject(commitError);
      return Promise.resolve([]);
    },
  } as never);
  let caught: unknown;
  try {
    await run(async (tx) => {
      await tx.unsafe("work");
    });
  } catch (error) {
    caught = error;
  }
  assert(caught === commitError);
  assert(calls.join(",") === "begin,work,commit,rollback");
});

Deno.test("reserved transaction runner rejects nesting and cleans up", async () => {
  const calls: string[] = [];
  const run = createReservedTransactionRunner({
    unsafe(sql: string) {
      calls.push(sql);
      return Promise.resolve([]);
    },
  } as never);
  let message = "";
  try {
    await run(async () => await run(() => Promise.resolve(undefined)));
  } catch (error) {
    message = error instanceof Error ? error.message : "";
  }
  assert(message === "nested reserved transactions are not supported");
  assert(calls.join(",") === "begin,rollback");
});

Deno.test("Railway rebuilds only for the complete worker dependency closure", () => {
  for (
    const path of [
      "/workers/telemetry-processor/**",
      "/supabase/functions/sherlock-rollout-ingest/**",
      "/supabase/functions/sherlock-activity-reducer/**",
      "/packages/frame-evidence/**",
      "/.dockerignore",
      "/railway.toml",
    ]
  ) {
    assert(railwayConfig.includes(`"${path}"`), `missing watch path ${path}`);
  }
  assert(railwayConfig.includes("drainingSeconds = 120"));
  assert(railwayConfig.includes("overlapSeconds = 0"));
  assert(railwayConfig.includes('restartPolicyType = "ON_FAILURE"'));
  assert(railwayConfig.includes("restartPolicyMaxRetries = 10"));
});

Deno.test("overload mode uses hysteresis and preserves one reduction lane", () => {
  const thresholds = { overloadEnterSeconds: 120, overloadExitSeconds: 60 };
  let state = { active: false, enterSamples: 0, exitSamples: 0 };
  state = updateOverloadState(state, 130, thresholds);
  assert(!state.active);
  state = updateOverloadState(state, 125, thresholds);
  assert(state.active);
  state = updateOverloadState(state, 61, thresholds);
  assert(state.active);
  state = updateOverloadState(state, 60, thresholds);
  assert(state.active);
  state = updateOverloadState(state, null, thresholds);
  assert(!state.active);
  assert(chooseOverloadJobKind(4, 1, 5) === "normalize");
  assert(chooseOverloadJobKind(5, 0, 5) === "reduce");
  assert(chooseOverloadJobKind(5, 1, 5) === "normalize");
});

Deno.test("overload normalization claims only a live-demand stream frontier", async () => {
  const calls: string[] = [];
  const prerequisite = {
    job_kind: "normalize",
    workload_class: "backfill",
  } as TelemetryJob;
  const queue = {
    claimLiveNormalizationFrontier(owner: string, leaseSeconds: number) {
      calls.push(`frontier:${owner}:${leaseSeconds}`);
      return Promise.resolve(prerequisite);
    },
    claim() {
      calls.push("ordinary");
      return Promise.resolve(null);
    },
  };
  let progress = 0;
  const claimed = await claimOverloadJob(
    queue as never,
    new Map(),
    {
      workerId: "worker-a",
      leaseSeconds: 120,
      normalizeReserved: 5,
    } as WorkerConfig,
    () => {
      progress += 1;
    },
  );
  assert(claimed === prerequisite);
  assert(calls.join(",") === "frontier:worker-a:120");
  assert(progress === 1, "a successful control query must refresh progress");
});

Deno.test("slow claims cannot starve overload maintenance", () => {
  const thresholds = { overloadEnterSeconds: 120, overloadExitSeconds: 60 };
  let overload = { active: false, enterSamples: 0, exitSamples: 0 };
  let now = 10_000;
  let lastSampleAt = 0;
  let samples = 0;
  let claims = 0;
  for (let pass = 0; pass < 10 && !overload.active; pass += 1) {
    if (maintenanceSampleDue(now, lastSampleAt)) {
      overload = updateOverloadState(overload, 130, thresholds);
      lastSampleAt = now;
      samples += 1;
    }
    let admissions = 0;
    // A claim takes four seconds while each prior job finishes, so active
    // capacity never fills. The pass limit must still return to maintenance.
    while (admissionAvailable(admissions, 0, 6)) {
      admissions += 1;
      claims += 1;
      now += 4_000;
    }
    assert(admissions === 1);
  }
  assert(overload.active);
  assert(samples === 2);
  assert(claims === 4);
});

Deno.test("only database pressure errors open the worker circuit", () => {
  assert(isCapacityError(Object.assign(new Error("too many connections"), {
    code: "53300",
  })));
  assert(isCapacityError(Object.assign(new Error("pool EMAX"), {
    code: "XX000",
  })));
  assert(isCapacityError(Object.assign(new Error("session pool exhausted"), {
    code: "EMAXCONNSESSION",
  })));
  assert(
    !isCapacityError(Object.assign(
      new Error("canceling statement due to statement timeout"),
      { code: "57014" },
    )),
  );
  assert(
    !isCapacityError(Object.assign(new Error("serialization"), {
      code: "40001",
    })),
  );
  assert(
    !isCapacityError(Object.assign(new Error("generic internal error"), {
      code: "XX000",
    })),
  );
  assert(capacityRetryMilliseconds(1, () => 0.5) === 30_000);
  assert(capacityRetryMilliseconds(3, () => 0.5) === 120_000);
});

Deno.test("transient database refusal is recoverable without hiding permanent failures", () => {
  assert(
    isRetryableDatabaseError(Object.assign(
      new Error("Failed to connect to database: {:error, :econnrefused}"),
      { code: "XX000" },
    )),
    "the exact production Supavisor refusal must recover in-process",
  );
  for (
    const code of [
      "ECONNREFUSED",
      "ECONNRESET",
      "ETIMEDOUT",
      "ECHECKOUTTIMEOUT",
      "CONNECTION_CLOSED",
      "08006",
      "57P03",
    ]
  ) {
    const error = Object.assign(new Error("connection unavailable"), {
      code,
      ...(["ECONNRESET", "ETIMEDOUT"].includes(code)
        ? { query: "select 1" }
        : {}),
    });
    assert(
      isRetryableDatabaseError(error),
      code,
    );
  }
  for (
    const [code, message] of [
      ["28P01", "password authentication failed"],
      ["40001", "serialization failure"],
      ["57014", "statement timeout"],
      ["ETIMEDOUT", "storage download timed out"],
      ["08004", "server rejected establishment of SQL connection"],
      ["XX000", "generic internal error"],
      ["XX000", "Failed to connect to database: {:error, :tenant_not_found}"],
      [
        "XX000",
        "Failed to connect to database: password authentication failed",
      ],
    ]
  ) {
    assert(
      !isRetryableDatabaseError(Object.assign(new Error(message), { code })),
      `${code} must fail fast`,
    );
  }
  const productionError = Object.assign(
    new Error("Failed to connect to database: {:error, :econnrefused}"),
    { code: "XX000" },
  );
  assert(databaseRetryMilliseconds(productionError, 1, () => 0.5) === 1_000);
  assert(databaseRetryMilliseconds(productionError, 6, () => 0.5) === 30_000);
  const checkoutError = Object.assign(new Error("pool checkout exhausted"), {
    code: "ECHECKOUTTIMEOUT",
  });
  assert(databaseRetryMilliseconds(checkoutError, 1, () => 0.5) === 30_000);
  let now = 0;
  const circuit = new DatabaseRecoveryCircuit(() => now, () => 0.5);
  assert(
    circuit.handle(productionError) === 1_000,
    "the in-loop circuit must absorb the exact production refusal",
  );
  assert(!circuit.beginProbe());
  now += 1_000;
  assert(circuit.beginProbe(), "only one half-open probe may reconnect");
  assert(!circuit.beginProbe());
  assert(circuit.completeProbe());
});

Deno.test("processing and control failures stay in one single-probe circuit", () => {
  let now = 0;
  const circuit = new DatabaseRecoveryCircuit(() => now, () => 0.5);
  const processingError = Object.assign(new Error("job EMAX"), {
    code: "XX000",
  });
  assert(
    circuit.handle(processingError) === 30_000,
    "processing capacity must be absorbed instead of rejecting the run loop",
  );
  assert(circuit.millisecondsUntilReady() === 30_000);
  now += 30_000;
  assert(circuit.isHalfOpen());
  assert(circuit.beginProbe(), "the first half-open claim must be admitted");
  assert(!circuit.beginProbe(), "a second half-open claim must be rejected");
  assert(circuit.hasProbeInFlight());

  const controlError = Object.assign(new Error("outer claim exhausted"), {
    code: "EMAXCONNSESSION",
  });
  assert(
    circuit.handle(controlError) === 60_000,
    "control capacity must reopen the same circuit instead of rejecting",
  );
  assert(!circuit.isHalfOpen());
  now += 60_000;
  assert(circuit.beginProbe());
  assert(!circuit.beginProbe());
  now += 300_000;
  assert(
    circuit.hasProbeInFlight(),
    "elapsed time alone must not admit work beside the probe",
  );
  assert(circuit.completeProbe());
  assert(circuit.millisecondsUntilReady() === 0);
});

Deno.test("worker supervisor retries connectivity failures without consuming platform restarts", async () => {
  const config = loadConfig({
    SUPABASE_DB_URL: "postgresql://example.invalid/postgres",
    SUPABASE_URL: "https://example.supabase.co",
    SUPABASE_SERVICE_ROLE_KEY: "test-secret",
  });
  const productionError = Object.assign(
    new Error("Failed to connect to database: {:error, :econnrefused}"),
    { code: "XX000" },
  );
  let runs = 0;
  const waits: number[] = [];
  await superviseWorker(
    config,
    () => {
      runs += 1;
      return runs === 1 ? Promise.reject(productionError) : Promise.resolve();
    },
    (milliseconds) => {
      waits.push(milliseconds);
      return Promise.resolve();
    },
    () => 0.5,
  );
  assert(
    runs === 2,
    "the same process must start a fresh worker after refusal",
  );
  assert(waits.length === 1 && waits[0] === 1_000);

  const authenticationError = Object.assign(
    new Error("password authentication failed"),
    { code: "28P01" },
  );
  let caught: unknown;
  try {
    await superviseWorker(
      config,
      () => Promise.reject(authenticationError),
      () => {
        throw new Error("permanent failures must not wait or retry");
      },
      () => 0.5,
    );
  } catch (error) {
    caught = error;
  }
  assert(
    caught === authenticationError,
    "authentication errors must fail fast",
  );
});

Deno.test("normalization rechecks its absolute deadline after projection", () => {
  assert(normalizationStatementTimeout(5_000, 10_000, () => 8_000) === 2_000);
  let rejected = false;
  try {
    normalizationStatementTimeout(5_000, 10_000, () => 10_001);
  } catch (error) {
    rejected = error instanceof Error && "code" in error &&
      error.code === "processing_deadline_exceeded";
  }
  assert(rejected, "expired projection budget must prevent database work");
});

Deno.test("live capacity is reserved and backfill remains bounded", () => {
  const config = { concurrency: 4, liveReserved: 3 };
  assert(chooseLane(0, 3, config) === "live");
  assert(chooseLane(3, 0, config) === "backfill");
  assert(chooseLane(3, 1, config) === "live");
  assert(alternateLane("live", 0, config) === "backfill");
  assert(
    alternateLane("live", 1, config) === null,
    "backfill must not borrow live-reserved capacity",
  );
  assert(
    alternateLane("backfill", 0, config) === "live",
    "live work may borrow the backfill slot",
  );
});

Deno.test("short jobs in both saturated lanes receive bounded admissions", () => {
  for (const liveReserved of [11, 6]) {
    const config = { concurrency: 12, liveReserved };
    let previous: "live" | "backfill" | undefined;
    const admissions: string[] = [];
    // Both queues stay nonempty, but every job finishes before the next poll.
    for (let pass = 0; pass < 20; pass++) {
      const lane = chooseLane(0, 0, config, previous);
      admissions.push(lane);
      previous = lane;
    }
    for (let pass = 1; pass < admissions.length; pass++) {
      assert(admissions[pass] !== admissions[pass - 1]);
    }
    assert(chooseLane(0, 12 - liveReserved, config, "live") === "live");
    assert(chooseLane(liveReserved, 0, config, "backfill") === "backfill");
  }
});

Deno.test("normal admission falls back to the actual lane and respects its cap", async () => {
  const calls: string[] = [];
  const liveJob = {
    workload_class: "live",
    job_kind: "normalize",
  } as TelemetryJob;
  const queue = {
    claim(lane: string) {
      calls.push(lane);
      return Promise.resolve(lane === "live" ? liveJob : null);
    },
  };
  const config = {
    concurrency: 12,
    liveReserved: 11,
    workerId: "test",
    leaseSeconds: 120,
  } as WorkerConfig;
  const actual = await claimNormalJob(
    queue as never,
    new Map(),
    config,
    () => {},
    "live",
  );
  assert(actual === liveJob);
  assert(calls.join(",") === "backfill,live");
  calls.length = 0;
  await claimNormalJob(
    queue as never,
    new Map(),
    config,
    () => {},
    actual!.workload_class,
  );
  assert(calls.join(",") === "backfill,live");
  const active = new Map<
    Promise<void>,
    Pick<TelemetryJob, "job_kind" | "workload_class">
  >();
  active.set(Promise.resolve(), {
    workload_class: "backfill",
    job_kind: "normalize",
  });
  calls.length = 0;
  const empty = {
    claim(lane: string) {
      calls.push(lane);
      return Promise.resolve(null);
    },
  };
  assert(
    await claimNormalJob(empty as never, active, config, () => {}, "live") ===
      null,
  );
  assert(calls.join(",") === "live,live");
});

Deno.test("retry backoff grows exponentially and caps", () => {
  assert(retryDelaySeconds(1, 5, 300) === 5);
  assert(retryDelaySeconds(4, 5, 300) === 40);
  assert(retryDelaySeconds(20, 5, 300) === 300);
});

Deno.test("worker reloads immutable fragment metadata beyond 100 MiB", () => {
  const locator = recordLocatorFromRow({
    record_index: "0",
    source_start_offset: "109051904",
    source_end_offset: "109051905",
    record_sha256: "a".repeat(64),
    native_type: null,
    native_payload_type: null,
    occurred_at: null,
    parse_status: "fragment",
    native_record_start_offset: "0",
    native_record_end_offset: "109051905",
    native_record_sha256: "b".repeat(64),
    fragment_index: "26",
    fragment_count: "27",
  });

  assert(locator.parse_status === "fragment");
  assert(locator.native_record_start_offset === 0);
  assert(locator.native_record_end_offset === 104 * 1024 * 1024 + 1);
  assert(locator.native_record_sha256 === "b".repeat(64));
  assert(locator.fragment_index === 26);
  assert(locator.fragment_count === 27);
});

Deno.test("session cutoffs use one index-preserving transaction", async () => {
  const sessions = Array.from(
    { length: 75 },
    (_, index) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
  );
  let transactions = 0;
  let cutoffQueries = 0;
  let cutoffParameters: unknown[] = [];
  const result = await resolveSessionCutoffs(
    async (callback) => {
      transactions += 1;
      return await callback({
        unsafe(sql: string, parameters: unknown[] = []) {
          if (sql === SESSION_CUTOFFS_SQL) {
            cutoffQueries += 1;
            cutoffParameters = parameters;
            return Promise.resolve(sessions.map((sessionId, index) => ({
              session_id: sessionId,
              cutoff: index === 0 ? "0" : String(index),
            })));
          }
          return Promise.resolve([]);
        },
      } as never);
    },
    "00000000-0000-4000-8000-000000000999",
    sessions,
    "test.normalizer.v1",
    performance.now() + 10_000,
  );
  assert(transactions === 1 && cutoffQueries === 1);
  assert(cutoffParameters[1] === sessions);
  assert(result.length === 74 && result[0].target_event_id === 1n);
  assert(SESSION_CUTOFFS_SQL.includes("left join lateral"));
  assert(SESSION_CUTOFFS_SQL.includes("order by e.id desc"));
  assert(SESSION_CUTOFFS_SQL.includes("limit 1"));
  assert(!SESSION_CUTOFFS_SQL.includes("group by"));
});

Deno.test("normalization schedules all reductions with one queue call", async () => {
  const targets = Array.from({ length: 75 }, (_, index) => ({
    workspace_id: "00000000-0000-4000-8000-000000000999",
    session_id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
    normalizer_version: "test.normalizer.v1",
    activity_version: "test.activity.v1",
    target_event_id: BigInt(index + 1),
    workload_class: "live" as const,
  }));
  let calls = 0;
  let scheduled: readonly unknown[] = [];
  await enqueueReductionTargets({
    enqueueReductions(options: readonly ReductionEnqueueOptions[]) {
      calls += 1;
      scheduled = options;
      return Promise.resolve();
    },
  } as never, targets);
  assert(calls === 1 && scheduled.length === targets.length);
});

Deno.test("batched reductions coalesce duplicate queue identities", () => {
  const base: ReductionEnqueueOptions = {
    workspaceId: "00000000-0000-4000-8000-000000000999",
    sessionId: "00000000-0000-4000-8000-000000000001",
    normalizerVersion: "test.normalizer.v1",
    activityVersion: "test.activity.v1",
    targetEventId: 10n,
    workloadClass: "backfill",
  };
  const coalesced = coalesceReductionTargets([
    {
      ...base,
      sessionId: "00000000-0000-4000-8000-000000000000",
      targetEventId: 5n,
    },
    base,
    { ...base, targetEventId: 30n },
    { ...base, targetEventId: 20n, workloadClass: "live" },
    { ...base, targetEventId: 0n },
  ]);
  assert(coalesced.length === 2);
  assert(coalesced[0].sessionId.endsWith("000000000000"));
  assert(coalesced[1].targetEventId === 30n);
  assert(coalesced[1].workloadClass === "live");
});

Deno.test("reduction targets only normalized sessions with no workspace scan", async () => {
  const visited: string[] = [];
  const result = await reduceAffectedSessions(
    "workspace-a",
    ["affected-session"],
    (sessionId) => {
      assert(sessionId === "affected-session");
      return Promise.resolve(42n);
    },
    {
      reduceSession(options) {
        visited.push(options.sessionId);
        assert(options.workspaceId === "workspace-a");
        assert(options.throughEventId === 42n);
        return Promise.resolve({
          candidate_count: 2,
          inserted_count: 2,
          tombstone_count: 0,
        });
      },
    },
  );
  assert(JSON.stringify(visited) === JSON.stringify(["affected-session"]));
  assert(result.session_count === 1 && result.inserted_count === 2);
});

Deno.test("targeted scheduling has no fifty-session ceiling", async () => {
  const sessions = Array.from({ length: 75 }, (_, index) => `session-${index}`);
  let reduced = 0;
  const result = await reduceAffectedSessions(
    "workspace-a",
    sessions,
    () => Promise.resolve(1n),
    {
      reduceSession() {
        reduced += 1;
        return Promise.resolve({
          candidate_count: 0,
          inserted_count: 0,
          tombstone_count: 0,
        });
      },
    },
  );
  assert(reduced === 75 && result.session_count === 75);
});

Deno.test("short jobs receive bounded kind fairness in normal and overload modes", async () => {
  const config = {
    concurrency: 12,
    liveReserved: 11,
    normalizeReserved: 11,
    workerId: "fair",
    leaseSeconds: 120,
  } as WorkerConfig;
  for (const overloaded of [false, true]) {
    let previousKind: "normalize" | "reduce" | undefined;
    let previousLane: "live" | "backfill" | undefined;
    const admitted: string[] = [];
    const queue = {
      claim(
        lane: "live" | "backfill",
        _owner: string,
        _lease: number,
        kind: "normalize" | "reduce",
      ) {
        assert(kind !== undefined, "kind must be explicit");
        return Promise.resolve(
          { job_kind: kind, workload_class: lane } as TelemetryJob,
        );
      },
      claimLiveNormalizationFrontier() {
        return Promise.resolve(
          { job_kind: "normalize", workload_class: "live" } as TelemetryJob,
        );
      },
    };
    for (let pass = 0; pass < 20; pass++) {
      // Every previous job finishes before the next admission; occupancy is zero.
      const job = overloaded
        ? await claimOverloadJob(
          queue as never,
          new Map(),
          config,
          () => {},
          previousKind,
        )
        : await claimNormalJob(
          queue as never,
          new Map(),
          config,
          () => {},
          previousLane,
          previousKind,
        );
      assert(job !== null);
      previousKind = job.job_kind;
      previousLane = job.workload_class;
      admitted.push(job.job_kind);
    }
    assert(admitted.filter((kind) => kind === "normalize").length === 10);
    assert(admitted.filter((kind) => kind === "reduce").length === 10);
  }
});

Deno.test("overload fallback cannot exceed the single reduction reservation", async () => {
  let ordinaryClaims = 0;
  const queue = {
    claimLiveNormalizationFrontier: () => Promise.resolve(null),
    claim: () => {
      ordinaryClaims++;
      return Promise.resolve(null);
    },
  };
  const active = new Map<
    Promise<void>,
    Pick<TelemetryJob, "job_kind" | "workload_class">
  >();
  active.set(Promise.resolve(), { job_kind: "reduce", workload_class: "live" });
  const job = await claimOverloadJob(
    queue as never,
    active,
    {
      normalizeReserved: 11,
      workerId: "test",
      leaseSeconds: 120,
    } as WorkerConfig,
  );
  assert(job === null);
  assert(ordinaryClaims === 0);
});

Deno.test("kind fallback accounts for the actual admission across both lanes", async () => {
  const calls: string[] = [];
  const config = {
    concurrency: 12,
    liveReserved: 11,
    workerId: "test",
    leaseSeconds: 120,
  } as WorkerConfig;
  const queue = {
    claim(lane: string, _owner: string, _lease: number, kind: string) {
      calls.push(`${lane}:${kind}`);
      return Promise.resolve(
        kind === "normalize"
          ? { job_kind: kind, workload_class: lane } as TelemetryJob
          : null,
      );
    },
  };
  const actual = await claimNormalJob(
    queue as never,
    new Map(),
    config,
    () => {},
    "live",
    "normalize",
  );
  assert(actual?.job_kind === "normalize");
  assert(calls.join(",") === "backfill:reduce,live:reduce,backfill:normalize");
  calls.length = 0;
  await claimNormalJob(
    queue as never,
    new Map(),
    config,
    () => {},
    actual!.workload_class,
    actual!.job_kind,
  );
  assert(calls[0] === "live:reduce");
});

const DATABASE_ENV = {
  SUPABASE_DB_URL: "postgresql://example.invalid/postgres",
};
const SUPABASE_STORAGE_ENV = {
  SUPABASE_URL: "https://example.supabase.co/",
  SUPABASE_SERVICE_ROLE_KEY: "test-secret",
};
const GCS_ENV = {
  SHERLOCK_RAW_STORAGE: "gcs",
  SHERLOCK_RAW_GCS_BUCKET: "raw-bucket",
};

Deno.test("raw storage defaults to Supabase and needs its settings only when used", () => {
  const supabase = loadConfig({ ...DATABASE_ENV, ...SUPABASE_STORAGE_ENV });
  assert(supabase.gcsBucket === null);
  assert(supabase.supabaseStorage?.url === "https://example.supabase.co");
  assert(rawStorage(supabase) instanceof SupabaseRawStorage);

  const gcs = loadConfig({ ...DATABASE_ENV, ...GCS_ENV });
  assert(gcs.gcsBucket === "raw-bucket" && gcs.supabaseStorage === null);
  assert(rawStorage(gcs) instanceof GcsRawStorage);

  const copying = loadConfig({
    ...DATABASE_ENV,
    ...SUPABASE_STORAGE_ENV,
    ...GCS_ENV,
    SHERLOCK_RAW_STORAGE_FALLBACK: "supabase",
  });
  assert(copying.gcsBucket === "raw-bucket");
  assert(copying.supabaseStorage?.serviceRoleKey === "test-secret");

  for (
    const [env, message] of [
      [{}, "SUPABASE_URL is required"],
      [
        { ...GCS_ENV, SHERLOCK_RAW_STORAGE_FALLBACK: "supabase" },
        "SUPABASE_URL is required",
      ],
      [
        { ...GCS_ENV, SHERLOCK_RAW_STORAGE_FALLBACK: "yes" },
        "SHERLOCK_RAW_STORAGE_FALLBACK must be supabase or none",
      ],
      [{ SHERLOCK_RAW_STORAGE: "gcs" }, "SHERLOCK_RAW_GCS_BUCKET is required"],
    ] as const
  ) {
    let thrown: unknown;
    try {
      loadConfig({ ...DATABASE_ENV, ...env });
    } catch (error) {
      thrown = error;
    }
    assert(thrown instanceof Error && thrown.message.startsWith(message));
  }
});

function gcsReader(
  answer: () => Response,
  fallback: { calls: [string, number, number][] } | null = null,
): { storage: GcsRawStorage; urls: string[]; fallbackReads: () => number } {
  const urls: string[] = [];
  let reads = 0;
  const storage = new GcsRawStorage(
    "raw-bucket",
    30_000,
    fallback && {
      download(path, expectedBytes, maximumDurationMs = 0) {
        fallback.calls.push([path, expectedBytes, maximumDurationMs]);
        return Promise.resolve(new Uint8Array([9]));
      },
    },
    () => reads += 1,
    (request, init) => {
      const url = String(request);
      assert(init?.signal instanceof AbortSignal);
      if (url.startsWith("http://metadata.google.internal/")) {
        return Promise.resolve(
          Response.json({ access_token: "token", expires_in: 3_600 }),
        );
      }
      urls.push(url);
      assert(
        new Headers(init?.headers).get("authorization") === "Bearer token",
      );
      return Promise.resolve(answer());
    },
  );
  return { storage, urls, fallbackReads: () => reads };
}

async function readError(work: Promise<unknown>): Promise<IngestError> {
  try {
    await work;
  } catch (error) {
    assert(error instanceof IngestError, `received ${error}`);
    return error;
  }
  throw new Error("the read should fail");
}

Deno.test("GCS reads use the committed path and size", async () => {
  const fallback = { calls: [] };
  const { storage, urls } = gcsReader(
    () => new Response(new Uint8Array([1, 2, 3])),
    fallback,
  );
  assert((await storage.download("w/a b.gz", 3)).join() === "1,2,3");
  assert(urls[0] === "https://storage.googleapis.com/raw-bucket/w/a%20b.gz");
  const oversized = await readError(storage.download("w/a b.gz", 2));
  assert(oversized.code === "processing_storage_size_mismatch");
  assert(fallback.calls.length === 0);
});

Deno.test("only an object missing in GCS is read from the fallback", async () => {
  const missing = () =>
    new Response("<Error><Code>NoSuchKey</Code></Error>", { status: 404 });
  const fallback = { calls: [] as [string, number, number][] };
  const copying = gcsReader(missing, fallback);
  assert((await copying.storage.download("w/a.gz", 1, 10_000)).join() === "9");
  assert(copying.fallbackReads() === 1);
  const [path, expectedBytes, budget] = fallback.calls[0];
  assert(path === "w/a.gz" && expectedBytes === 1);
  assert(budget > 9_000 && budget <= 10_000, `fallback got ${budget} ms`);

  const copied = await readError(gcsReader(missing).storage.download("a", 1));
  assert(copied.code === "processing_storage_read_failed");
  assert(copied.message.includes("404") && copied.status === 500);

  for (
    const [status, body, expectedStatus] of [
      [403, "AccessDenied", 500],
      [503, "backend error", 503],
      [404, "<Error><Code>NoSuchBucket</Code></Error>", 500],
    ] as const
  ) {
    const unused = { calls: [] };
    const { storage } = gcsReader(() => new Response(body, { status }), unused);
    const error = await readError(storage.download("a", 1));
    assert(error.code === "processing_storage_read_failed");
    assert(error.status === expectedStatus, `${status} gave ${error.status}`);
    assert(unused.calls.length === 0, `${status} must not use the fallback`);
  }
});
