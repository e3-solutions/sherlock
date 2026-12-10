import { buildFrameOverview, decodeFrameOverview, getOverviewAuthorization, previewSummary } from "../shared/frame-overview.js";
import postgres from "postgres";
import { readFileSync } from "node:fs";
import { URL as FileURL } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";

import {
  BUCKET_MS,
  CLAUDE_NORMALIZER_VERSION,
  decodeSnapshotToken,
  encodeProjectionSnapshotToken,
  classificationSnapshotQuery,
  INTERVAL_PROMPTS_SQL,
  INTERVAL_WORK_SQL,
  NORMALIZER_VERSIONS,
  DirectFlameSource,
  FRAME_VERSION,
  INTERVAL_PULL_REQUESTS_SQL,
  LEGACY_CODEX_NORMALIZER_VERSION,
  NORMALIZER_VERSION,
  PROJECTION_FLAME_SQL,
  PROJECTION_FLAME_COUNTS_SQL,
  PROJECTION_INTERVAL_PROMPTS_SQL,
  PROJECTION_INTERVAL_SUMMARIES_SQL,
  PROJECTION_INTERVAL_WORK_SQL,
} from "./flame-source.js";
import { expectUsageQueryParity } from "./test-fixtures/usage-query-oracle.js";
import { createSherlockQuerySource } from "./mcp-query-source.js";

const DATABASE_URL = process.env.SHERLOCK_TEST_DATABASE_URL;
const FIXED_NOW = new Date("2026-08-18T12:10:00.000Z");
const describePostgres = DATABASE_URL ? describe : describe.skip;

function nativeItemId(at) {
  const milliseconds = BigInt(at.getTime()).toString(16).padStart(12, "0");
  return `item_${milliseconds.slice(0, 8)}-${milliseconds.slice(8)}-7000-8000-000000000000`;
}

function bucketIndex(at) {
  const end = Math.floor(FIXED_NOW.getTime() / BUCKET_MS) * BUCKET_MS;
  const start = end - 24 * 60 * 60 * 1000;
  return Math.floor((at.getTime() - start) / BUCKET_MS);
}

function collectPlanRelations(value, relations = new Set(), excludedSubplan = null) {
  if (Array.isArray(value)) {
    for (const item of value) collectPlanRelations(item, relations, excludedSubplan);
  } else if (value && typeof value === "object") {
    if (excludedSubplan !== null && value["Subplan Name"] === excludedSubplan) return relations;
    if (typeof value["Relation Name"] === "string") {
      relations.add(value["Relation Name"]);
    }
    for (const child of Object.values(value)) collectPlanRelations(child, relations, excludedSubplan);
  }
  return relations;
}

function findPlanSubplan(value, subplanName) {
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findPlanSubplan(item, subplanName);
      if (found) return found;
    }
  } else if (value && typeof value === "object") {
    if (value["Subplan Name"] === subplanName) return value;
    for (const child of Object.values(value)) {
      const found = findPlanSubplan(child, subplanName);
      if (found) return found;
    }
  }
  return null;
}

function collectPlanIndexes(value, indexes = new Set()) {
  if (Array.isArray(value)) {
    for (const item of value) collectPlanIndexes(item, indexes);
  } else if (value && typeof value === "object") {
    if (typeof value["Index Name"] === "string") {
      indexes.add(value["Index Name"]);
    }
    for (const child of Object.values(value)) collectPlanIndexes(child, indexes);
  }
  return indexes;
}

async function cleanup(sql, workspaceId) {
  await sql.unsafe("delete from github.commit_pr_lookups where workspace_id = $1", [workspaceId]);
  await sql.unsafe("delete from telemetry.session_scm where workspace_id = $1", [workspaceId]);
  await sql.unsafe(
    "delete from processing.telemetry_jobs where workspace_id = $1",
    [workspaceId],
  );
  await sql.unsafe("delete from telemetry.events where workspace_id = $1", [
    workspaceId,
  ]);
  await sql.unsafe(
    "delete from telemetry.native_records where workspace_id = $1",
    [workspaceId],
  );
  await sql.unsafe(
    "delete from telemetry.ingest_batches where workspace_id = $1",
    [workspaceId],
  );
  await sql.unsafe("delete from telemetry.sessions where workspace_id = $1", [
    workspaceId,
  ]);
  await sql.unsafe("delete from telemetry.people where workspace_id = $1", [
    workspaceId,
  ]);
  await sql.unsafe("delete from telemetry.workspaces where id = $1", [workspaceId]);
}

describePostgres("Sherlock Flame PostgreSQL integration", () => {
  beforeAll(async () => {
    const sql = postgres(DATABASE_URL, { max: 1, prepare: false });
    try {
      await sql.unsafe("grant sherlock_reader to postgres");
    } finally {
      await sql.end({ timeout: 5 });
    }
  });

  it("lets the shared backend login assume the MCP read-only role", async () => {
    const workspaceId = crypto.randomUUID();
    const conflictingDatabaseUrl = new URL(DATABASE_URL);
    conflictingDatabaseUrl.searchParams.set("application_name", "railway");
    const source = new DirectFlameSource({
      databaseUrl: conflictingDatabaseUrl.toString(),
      workspaceId,
      expectedEmailDomain: "e3group.ai",
    });
    const inspector = postgres(DATABASE_URL, { max: 1, prepare: false });
    try {
      await source.reserveCapacity();
      const capacityRows = await inspector.unsafe(
        `select count(*)::integer as connections
           from pg_stat_activity
          where application_name = $1`,
        [`sherlock-dashboard:${workspaceId}`],
      );
      expect(capacityRows[0].connections).toBe(2);
      await expect(source.readiness()).resolves.toEqual({
        status: "ok",
        mode: "sherlock_backend_aggregate",
      });
      await expect(source.fetchDay({ now: FIXED_NOW })).resolves.toMatchObject({
        latest: null,
        people: [],
      });
    } finally {
      await source.close();
      await inspector.end({ timeout: 5 });
    }
  }, 30_000);

  it("keeps frame evidence planner statistics on the tuned threshold", async () => {
    const sql = postgres(DATABASE_URL, { max: 1, prepare: false });
    try {
      const [table] = await sql.unsafe(
        `select reloptions
           from pg_class c
           join pg_namespace n on n.oid = c.relnamespace
          where n.nspname = 'analytics'
            and c.relname = 'frame_evidence_revisions'`,
      );
      expect(table.reloptions).toEqual(expect.arrayContaining([
        "autovacuum_analyze_scale_factor=0.02",
        "autovacuum_analyze_threshold=5000",
      ]));
    } finally {
      await sql.end({ timeout: 5 });
    }
  });

  it("preserves original freshness receipts for visible activity and live normalization", async () => {
    const sql = postgres(DATABASE_URL, { max: 1, prepare: false });
    const rollback = new Error("roll back the synthetic freshness fixture");
    try {
      await sql.begin(async (tx) => {
        // Keep the original SECURITY DEFINER body and its planner settings as
        // an independent oracle. Both calls share one transaction timestamp.
        const original = readFileSync(new FileURL(
          "../../../../supabase/migrations/20260821202758_add_dashboard_freshness.sql",
          import.meta.url,
        ), "utf8").split("$$;")[0] + "$$;";
        await tx.unsafe(original.replace(
          "analytics.read_dashboard_freshness", "pg_temp.original_dashboard_freshness",
        ));
        await tx.unsafe(`
          alter function pg_temp.original_dashboard_freshness(uuid, text, text[], integer)
            set enable_nestloop = off;
          alter function pg_temp.original_dashboard_freshness(uuid, text, text[], integer)
            set enable_seqscan = off;
        `);
        const [{ now }] = await tx.unsafe("select transaction_timestamp() as now");
        const ago = (minutes) => new Date(now.getTime() - minutes * 60_000);
        const workspaceId = crypto.randomUUID();
        await tx.unsafe(
          "insert into telemetry.workspaces (id, slug, name) values ($1, $2, 'Synthetic freshness')",
          [workspaceId, `freshness-${workspaceId}`],
        );
        const people = {};
        for (const [name, email, github] of [
          ["visible", "visible@e3group.ai", "synthetic-visible"],
          ["quiet", "quiet@e3group.ai", "synthetic-quiet"],
          ["foreign", "foreign@sixtyfour.ai", "synthetic-foreign"],
          ["smoke", "smoke@e3group.ai", "sherlock-smoke"],
        ]) {
          const personId = crypto.randomUUID();
          const sessionId = crypto.randomUUID();
          await tx.unsafe(
            `insert into telemetry.people (id, workspace_id, identity_key, display_name, email, github_id)
             values ($1, $2, $3, $3, $4, $5)`,
            [personId, workspaceId, name, email, github],
          );
          await tx.unsafe(
            `insert into telemetry.sessions (id, workspace_id, person_id, collector_key,
               native_session_id, actor_role, role_version, started_at)
             values ($1, $2, $3, 'synthetic', $4, 'primary', 'synthetic.v1', $5)`,
            [sessionId, workspaceId, personId, sessionId, ago(180)],
          );
          people[name] = { personId, sessionId };
        }

        const batch = async (person, minutes, status = "succeeded", workload = "live") => {
          const id = crypto.randomUUID();
          await tx.unsafe(
            `insert into telemetry.ingest_batches (
               id, workspace_id, person_id, collector_key, source_kind, source_stream_key,
               generation_key, generation_seq, start_offset, end_offset, source_byte_count,
               source_sha256, storage_path, storage_encoding, stored_byte_count, stored_sha256,
               record_count, contract_version, committed_at
             ) values ($1, $2, $3, 'synthetic', 'rollout', $4, 'synthetic', 0, 0, 100, 100,
                       repeat('a',64), $4, 'identity', 100, repeat('b',64), 100, 'synthetic.v1', $5)`,
            [id, workspaceId, person.personId, `synthetic/${id}`, ago(minutes)],
          );
          const leased = status === "leased";
          await tx.unsafe(
            `update processing.telemetry_jobs
                set status = $2, workload_class = $3, lease_token = $4, lease_owner = $5,
                    lease_started_at = $6, lease_expires_at = $7, completed_at = $8
              where workspace_id = $9 and batch_id = $1 and job_kind = 'normalize'`,
            [id, status, workload, leased ? crypto.randomUUID() : null,
              leased ? "synthetic-worker" : null, leased ? ago(1) : null,
              leased ? ago(-1) : null, status === "succeeded" ? now : null, workspaceId],
          );
          return id;
        };
        const visibleBatch = await batch(people.visible, 12);
        await batch(people.quiet, 1);
        const foreignBatch = await batch(people.foreign, 0, "queued");
        const smokeBatch = await batch(people.smoke, 0, "queued");
        await batch(people.visible, 20, "queued");
        await batch(people.visible, 10, "leased");
        await batch(people.visible, 30, "queued", "backfill");
        await batch(people.visible, 35, "succeeded");

        let recordIndex = 0;
        const event = async ({ person = people.visible, batchId = visibleBatch,
          occurred = ago(5), received = ago(4), native = null, logical = null,
          priority = 100, replay = false, actor = "primary", version = NORMALIZER_VERSION } = {}) => {
          const index = recordIndex++;
          const [record] = await tx.unsafe(
            `insert into telemetry.native_records (
               workspace_id, batch_id, record_index, source_start_offset, source_end_offset,
               record_sha256, native_type, parse_status
             ) values ($1, $2, $3::integer, $3::bigint, $3::bigint + 1, repeat('c',64), 'message', 'ok')
             returning id`,
            [workspaceId, batchId, index],
          );
          await tx.unsafe(
            `insert into telemetry.events (
               workspace_id, session_id, source_record_id, normalizer_version, projection_index,
               canonical_scope_key, logical_event_key, source_priority, is_replay,
               event_kind, event_subtype, actor_role, occurred_at, observed_at,
               server_received_at, native_item_id
             ) values ($1, $2, $3, $4, 0, 'synthetic', $5, $6, $7,
                       'message', 'user_message', $8, $9, $9, $10, $11)`,
            [workspaceId, person.sessionId, record.id, version, logical,
              priority, replay, actor, occurred, received, native],
          );
        };
        // Native UUIDv7 time takes precedence in both directions. Ranking must
        // also exclude a newer low-priority duplicate from both watermarks.
        await event({ native: nativeItemId(ago(5)), occurred: ago(120) });
        await event({ native: nativeItemId(ago(120)), occurred: ago(1), received: ago(0) });
        await event({ logical: "duplicate", occurred: ago(10), received: ago(9) });
        await event({ logical: "duplicate", priority: 10, occurred: ago(2), received: ago(0) });
        await event({ person: people.foreign, batchId: foreignBatch, occurred: ago(1), received: ago(0) });
        await event({ person: people.smoke, batchId: smokeBatch, occurred: ago(1), received: ago(0) });
        await event({ replay: true, occurred: ago(1), received: ago(0) });
        await event({ actor: "automation", occurred: ago(1), received: ago(0) });
        await event({ version: CLAUDE_NORMALIZER_VERSION, occurred: ago(1), received: ago(0) });

        await tx.unsafe("set local role sherlock_reader");
        for (const id of [workspaceId, crypto.randomUUID()]) {
          const params = [id, "e3group.ai", [NORMALIZER_VERSION], 500];
          const reference = await tx.unsafe(
            "select * from pg_temp.original_dashboard_freshness($1, $2, $3, $4)", params,
          );
          const actual = await tx.unsafe(
            "select * from analytics.read_dashboard_freshness($1, $2, $3, $4)", params,
          );
          expect([...actual]).toEqual([...reference]);
          const globals = {
            read_at: now,
            raw_watermark: id === workspaceId ? ago(1) : null,
            canonical_watermark: id === workspaceId ? ago(4) : null,
            oldest_pending_normalize: id === workspaceId ? ago(20) : null,
            pending_normalize_count: id === workspaceId ? "2" : "0",
          };
          const expected = id === workspaceId
            ? [
              { ...globals, person_id: people.visible.personId, latest_canonical_activity: ago(5) },
              { ...globals, person_id: people.quiet.personId, latest_canonical_activity: null },
            ].sort((a, b) => a.person_id.localeCompare(b.person_id))
            : [{ ...globals, person_id: null, latest_canonical_activity: null }];
          expect([...actual]).toEqual(expected);
        }
        for (const params of [
          [workspaceId, "example.test", [NORMALIZER_VERSION], 500],
          [workspaceId, "e3group.ai", [], 500],
          [workspaceId, "e3group.ai", [NORMALIZER_VERSION], 1001],
        ]) {
          for (const functionName of ["pg_temp.original_dashboard_freshness", "analytics.read_dashboard_freshness"]) {
            const rows = await tx.unsafe(`select * from ${functionName}($1, $2, $3, $4)`, params);
            expect([...rows]).toEqual([]);
          }
        }
        throw rollback;
      });
    } catch (error) {
      if (error !== rollback) throw error;
    } finally {
      await sql.end({ timeout: 5 });
    }
  }, 30_000);

  it("hides people who left from windows that start at or after they left", async () => {
    const workspaceId = crypto.randomUUID();
    const sql = postgres(DATABASE_URL, { max: 1, prepare: false });
    const dayStart = new Date(FIXED_NOW.getTime() - 24 * 60 * 60 * 1000);
    const people = {
      stays: [crypto.randomUUID(), "A Stays", null],
      leftLongAgo: [crypto.randomUUID(), "B Left long ago", "2026-01-01T00:00:00.000Z"],
      leavesLater: [crypto.randomUUID(), "C Leaves later", "2099-01-01T00:00:00.000Z"],
      leftAtWindowStart: [crypto.randomUUID(), "D Left at window start", dayStart.toISOString()],
      leftInsideWindow: [
        crypto.randomUUID(), "E Left inside window",
        new Date(dayStart.getTime() + 1).toISOString(),
      ],
    };
    const ids = (...keys) => keys.map((key) => people[key][0]);
    let source;

    try {
      await sql.unsafe(
        `insert into telemetry.workspaces (id, slug, name)
         values ($1, $2, 'Left people fixture')`,
        [workspaceId, `left-people-${workspaceId}`],
      );
      for (const [id, name, leftAt] of Object.values(people)) {
        await sql.unsafe(
          `insert into telemetry.people (
             id, workspace_id, identity_key, display_name, email, left_at
           ) values ($1, $2, $3, $4, $5, $6::timestamptz)`,
          [id, workspaceId, `left-${id}`, name, `left-${id}@e3group.ai`, leftAt],
        );
      }

      source = new DirectFlameSource({
        databaseUrl: DATABASE_URL,
        workspaceId,
        expectedEmailDomain: "e3group.ai",
        projectionEnabled: false,
      });
      const day = await source.fetchDay({ now: FIXED_NOW });
      expect(day.people.map(({ id }) => id)).toEqual(
        ids("stays", "leavesLater", "leftInsideWindow"),
      );

      for (const query of [PROJECTION_FLAME_SQL, PROJECTION_FLAME_COUNTS_SQL]) {
        const rows = await source.transaction((tx) => tx.unsafe(query, [
          workspaceId, day.start, FIXED_NOW.toISOString(),
          FRAME_VERSION, FIXED_NOW.toISOString(), "e3group.ai",
        ]));
        expect([...new Set(rows.map((row) => row.person_id))]).toEqual(
          ids("stays", "leavesLater", "leftInsideWindow"),
        );
      }

      // An older window still shows everyone, including people who left since.
      const older = await source.fetchDay({ now: new Date("2025-12-31T12:00:00.000Z") });
      expect(older.people.map(({ id }) => id)).toEqual(
        ids("stays", "leftLongAgo", "leavesLater", "leftAtWindowStart", "leftInsideWindow"),
      );

      // The live receipt applies the same rule to its own (current) window, so
      // it matches the current timeline roster exactly.
      const freshness = await source.fetchFreshness();
      const current = await source.fetchDay();
      expect(freshness.people.map(({ id }) => id).sort()).toEqual(
        ids("stays", "leavesLater").sort(),
      );
      expect(current.people.map(({ id }) => id)).toEqual(ids("stays", "leavesLater"));

      // Their rows are kept.
      const [{ kept }] = await sql.unsafe(
        "select count(*)::integer kept from telemetry.people where workspace_id = $1",
        [workspaceId],
      );
      expect(kept).toBe(5);
    } finally {
      if (source) await source.close();
      try {
        await cleanup(sql, workspaceId);
      } finally {
        await sql.end({ timeout: 5 });
      }
    }
  }, 30_000);

  it("shows only the dashboard's expected email domain", async () => {
    const workspaceId = crypto.randomUUID();
    const coreEdgeId = crypto.randomUUID();
    const e3Id = crypto.randomUUID();
    const unmatchedId = crypto.randomUUID();
    const sql = postgres(DATABASE_URL, { max: 1, prepare: false });
    let source;

    try {
      await sql.unsafe(
        `insert into telemetry.workspaces (id, slug, name)
         values ($1, $2, $3)`,
        [workspaceId, `roster-${workspaceId}`, "Roster preference fixture"],
      );
      await sql.unsafe(
        `insert into telemetry.people (
           id, workspace_id, identity_key, display_name, email, github_id
         ) values
           ($1, $4, $5, 'Silin', 'silin@coreedgesolution.com', 'silin144'),
           ($2, $4, $6, 'Silin', 'silin@e3group.ai', 'silin144'),
           ($3, $4, $7, 'Unmatched', 'unmatched@coreedgesolution.com', 'unmatched')`,
        [
          coreEdgeId,
          e3Id,
          unmatchedId,
          workspaceId,
          `email:silin-core-${workspaceId}`,
          `email:silin-e3-${workspaceId}`,
          `email:unmatched-${workspaceId}`,
        ],
      );

      source = new DirectFlameSource({
        databaseUrl: DATABASE_URL,
        workspaceId,
        expectedEmailDomain: "e3group.ai",
      });
      const payload = await source.fetchDay({ now: FIXED_NOW });

      expect(payload.people.map(({ id }) => id)).toEqual([e3Id]);
    } finally {
      if (source) await source.close();
      try {
        await cleanup(sql, workspaceId);
      } finally {
        await sql.end({ timeout: 5 });
      }
    }
  }, 30_000);

  it("uses the next human summary without changing projected prompt evidence", async () => {
    const workspaceId = crypto.randomUUID();
    const personId = crypto.randomUUID();
    const sessionId = crypto.randomUUID();
    const batchId = crypto.randomUUID();
    const sql = postgres(DATABASE_URL, { max: 1, prepare: false });
    const bucketStart = new Date("2026-08-18T12:00:00.000Z");
    const runtimeAt = new Date(bucketStart.getTime() + 1_000);
    const humanAt = new Date(bucketStart.getTime() + 2_000);
    const runtimeContent =
      "<recommended_plugins>machine context</recommended_plugins>";
    const humanContent = "Fix the dashboard session titles";

    try {
      await sql.unsafe(
        `insert into telemetry.workspaces (id, slug, name)
         values ($1, $2, 'Summary filter fixture')`,
        [workspaceId, `summary-filter-${workspaceId}`],
      );
      await sql.unsafe(
        `insert into telemetry.people (
           id, workspace_id, identity_key, display_name, email
         ) values ($1, $2, $3, 'Summary User', 'summary@e3group.ai')`,
        [personId, workspaceId, `summary-person-${personId}`],
      );
      await sql.unsafe(
        `insert into telemetry.sessions (
           id, workspace_id, person_id, collector_key, native_session_id,
           actor_role, role_version, started_at
         ) values ($1, $2, $3, 'summary-collector', 'summary-session',
                   'primary', 'summary-role.v1', $4)`,
        [sessionId, workspaceId, personId, bucketStart.toISOString()],
      );
      await sql.unsafe(
        `insert into telemetry.ingest_batches (
           id, workspace_id, person_id, collector_key, source_provider,
           source_kind, source_stream_key, generation_key, generation_seq,
           start_offset, end_offset, source_byte_count, source_sha256,
           storage_path, storage_encoding, stored_byte_count, stored_sha256,
           record_count, contract_version, first_occurred_at, last_occurred_at
         ) values (
           $1, $2, $3, 'summary-collector', 'codex', 'rollout',
           'summary-stream', 'summary-generation', 0, 0, 2, 2, repeat('a', 64),
           $4, 'identity', 2, repeat('b', 64), 2,
           'sherlock.rollout-batch.v1', $5, $6
         )`,
        [
          batchId,
          workspaceId,
          personId,
          `summary-tests/${batchId}.jsonl`,
          runtimeAt.toISOString(),
          humanAt.toISOString(),
        ],
      );
      const records = await sql.unsafe(
        `insert into telemetry.native_records (
           workspace_id, batch_id, record_index, source_start_offset,
           source_end_offset, record_sha256, native_type,
           native_payload_type, occurred_at, parse_status
         ) values
           ($1, $2, 0, 0, 1, repeat('c', 64), 'event_msg', 'user_message', $3, 'ok'),
           ($1, $2, 1, 1, 2, repeat('d', 64), 'event_msg', 'user_message', $4, 'ok')
         returning id`,
        [workspaceId, batchId, runtimeAt.toISOString(), humanAt.toISOString()],
      );
      const events = await sql.unsafe(
        `insert into telemetry.events (
           workspace_id, session_id, source_record_id, normalizer_version,
           projection_index, source_priority, event_kind, event_subtype,
           actor_role, occurred_at, observed_at, server_received_at,
           message_role, message_origin, content_sha256, content_byte_size,
           content_excerpt
         ) values
           ($1, $2, $3, $5, 0, 100, 'message', 'user_message', 'primary',
            $6, $6, $6, 'user', 'human', repeat('e', 64),
            octet_length($8::text), $8),
           ($1, $2, $4, $5, 0, 100, 'message', 'user_message', 'primary',
            $7, $7, $7, 'user', 'human', repeat('f', 64),
            octet_length($9::text), $9)
         returning id`,
        [
          workspaceId,
          sessionId,
          records[0].id,
          records[1].id,
          NORMALIZER_VERSION,
          runtimeAt.toISOString(),
          humanAt.toISOString(),
          runtimeContent,
          humanContent,
        ],
      );
      const receipts = await sql.unsafe(
        `insert into analytics.frame_projection_receipts (
           workspace_id, session_id, person_id, frame_version,
           covered_from, covered_through, through_event_id,
           source_event_count, source_state_sha256, request_generation,
           session_updated_at
         ) values (
           $1, $2, $3, $4, $5, $6, $7, 2, repeat('1', 64), 1,
           (select updated_at from telemetry.sessions
             where workspace_id = $1 and id = $2)
         ) returning id`,
        [
          workspaceId,
          sessionId,
          personId,
          FRAME_VERSION,
          bucketStart.toISOString(),
          new Date(bucketStart.getTime() + BUCKET_MS).toISOString(),
          events[1].id,
        ],
      );
      await sql.unsafe(
        `insert into analytics.frame_evidence_revisions (
           receipt_id, workspace_id, session_id, person_id, frame_version,
           evidence_kind, source_event_id, anchor_observed_at, observed_at,
           actor_role, event_kind, event_subtype, message_role, message_origin,
           prompt_identity, is_summary_candidate, is_tombstone
         ) values
           ($1, $2, $3, $4, $5, 'activity', $6, $8, $8, 'primary',
            'message', 'user_message', 'user', 'human', null, true, false),
           ($1, $2, $3, $4, $5, 'activity', $7, $9, $9, 'primary',
            'message', 'user_message', 'user', 'human', null, true, false),
           ($1, $2, $3, $4, $5, 'prompt', $6, $8, $8, 'primary',
            'message', 'user_message', 'user', 'human', 'event:runtime', false, false),
           ($1, $2, $3, $4, $5, 'prompt', $7, $9, $9, 'primary',
            'message', 'user_message', 'user', 'human', 'event:human', false, false)`,
        [
          receipts[0].id,
          workspaceId,
          sessionId,
          personId,
          FRAME_VERSION,
          events[0].id,
          events[1].id,
          runtimeAt.toISOString(),
          humanAt.toISOString(),
        ],
      );
      const snapshot = (await sql.unsafe(
        "select pg_current_snapshot()::text snapshot",
      ))[0].snapshot;
      const queryArguments = [
        workspaceId,
        FRAME_VERSION,
        snapshot,
        personId,
        bucketStart.toISOString(),
        new Date(bucketStart.getTime() + BUCKET_MS).toISOString(),
        bucketStart.toISOString(),
        new Date(bucketStart.getTime() + BUCKET_MS).toISOString(),
        "e3group.ai",
      ];
      const work = await sql.unsafe(PROJECTION_INTERVAL_WORK_SQL, [
        ...queryArguments,
        200,
      ]);
      expect(work[0]).not.toHaveProperty("summary");
      const summaries = await sql.unsafe(PROJECTION_INTERVAL_SUMMARIES_SQL, [
        workspaceId,
        FRAME_VERSION,
        snapshot,
        personId,
        bucketStart.toISOString(),
        new Date(bucketStart.getTime() + BUCKET_MS).toISOString(),
        sql.array([sessionId]),
        "e3group.ai",
      ]);
      const prompts = await sql.unsafe(PROJECTION_INTERVAL_PROMPTS_SQL, [
        ...queryArguments,
        200,
      ]);

      expect(work).toHaveLength(1);
      expect(summaries).toEqual([{
        session_id: sessionId,
        semantic_role: "agent",
        summary: humanContent,
      }]);
      expect(prompts.map(({ content_excerpt }) => content_excerpt)).toEqual([
        runtimeContent,
        humanContent,
      ]);
      expect(Number(prompts[0].eligible_prompt_count)).toBe(2);

      // COR-5727: a bar's work scan covers only that bar, but its summary is
      // still the session's first readable summary across the snapshot day.
      const laterBarStart = new Date(bucketStart.getTime() + BUCKET_MS);
      const laterAt = new Date(laterBarStart.getTime() + 5_000);
      const [laterEvent] = await sql.unsafe(
        `insert into telemetry.events (
           workspace_id, session_id, source_record_id, normalizer_version,
           projection_index, source_priority, event_kind, event_subtype,
           actor_role, occurred_at, observed_at, server_received_at
         ) values ($1, $2, $3, $4, 1, 100, 'reasoning', 'reasoning',
                   'primary', $5, $5, $5)
         returning id::text id`,
        [workspaceId, sessionId, records[0].id, NORMALIZER_VERSION, laterAt.toISOString()],
      );
      await sql.unsafe(
        `insert into analytics.frame_evidence_revisions (
           receipt_id, workspace_id, session_id, person_id, frame_version,
           evidence_kind, source_event_id, anchor_observed_at, observed_at,
           actor_role, event_kind, event_subtype, message_role, message_origin,
           prompt_identity, is_summary_candidate, is_tombstone
         ) values ($1, $2, $3, $4, $5, 'activity', $6, $7, $7, 'primary',
                   'reasoning', 'reasoning', null, null, null, false, false)`,
        [receipts[0].id, workspaceId, sessionId, personId, FRAME_VERSION,
          laterEvent.id, laterAt.toISOString()],
      );
      const read = new Date(bucketStart.getTime() + 3 * BUCKET_MS);
      const laterSnapshot = (await sql.unsafe(
        "select pg_current_snapshot()::text snapshot",
      ))[0].snapshot;
      const source = new DirectFlameSource({
        databaseUrl: DATABASE_URL,
        workspaceId,
        expectedEmailDomain: "e3group.ai",
      });
      try {
        const interval = await source.fetchInterval({
          personId,
          start: laterBarStart.toISOString(),
          snapshot: encodeProjectionSnapshotToken({
            snapshot: laterSnapshot, read, frameVersion: FRAME_VERSION,
          }),
          now: read,
        });
        expect(interval.work).toHaveLength(1);
        expect(interval.work[0]).toMatchObject({
          sessionId,
          role: "agent",
          eventCount: 1,
          firstAt: laterAt.toISOString(),
          summary: humanContent,
        });
        expect(interval.prompts).toEqual([]);
      } finally {
        await source.close();
      }
    } finally {
      await sql.unsafe(
        "delete from analytics.frame_evidence_revisions where workspace_id = $1",
        [workspaceId],
      ).catch(() => undefined);
      await sql.unsafe(
        "delete from analytics.frame_projection_receipts where workspace_id = $1",
        [workspaceId],
      ).catch(() => undefined);
      try {
        await cleanup(sql, workspaceId);
      } finally {
        await sql.end({ timeout: 5 });
      }
    }
  }, 30_000);

  it("activates a snapshot-stable projection with parity and blocks direct smoke detail", async () => {
    const workspaceId = crypto.randomUUID();
    const personId = crypto.randomUUID();
    const sessionId = crypto.randomUUID();
    const guardianSessionId = crypto.randomUUID();
    const workerSessionId = crypto.randomUUID();
    const batchId = crypto.randomUUID();
    const sql = postgres(DATABASE_URL, { max: 2, prepare: false });
    let source;
    const bucketStart = new Date(
      Math.floor(FIXED_NOW.getTime() / BUCKET_MS) * BUCKET_MS - BUCKET_MS,
    );
    const observedAt = new Date(bucketStart.getTime() + 1_000);
    const scmReceivedAt = new Date(observedAt.getTime() + 2_000);
    const promptSourceAt = new Date(bucketStart.getTime() - 10_000);
    const promptNativeItemId = nativeItemId(observedAt);
    const partialRead = new Date(FIXED_NOW.getTime() + 2_000);
    const partialActivityAt = new Date(FIXED_NOW.getTime() + 1_000);
    const newestGuardianAt = new Date(partialActivityAt.getTime() + 500);
    const commitSha = "1".repeat(40);
    const secondCommitSha = "2".repeat(40);
    const linksAt = (receipt) => sql.unsafe(INTERVAL_PULL_REQUESTS_SQL, [
      workspaceId, receipt.snapshot, partialRead.toISOString(), [sessionId],
    ]);
    const appendLookup = (sha, {
      outcome = "matched",
      number = 54,
      terminalAt = null,
      createdAt = partialRead,
    } = {}) => sql.unsafe(
      `insert into github.commit_pr_lookups (
         workspace_id, source_version, repository_full_name, commit_sha,
         outcome, pull_request_number, pull_request_terminal_at, created_at
       ) values ($1, 'sherlock.github-associated-pulls.v1',
                 'e3-solutions/sherlock', $2, $3, $4, $5, $6)`,
      [workspaceId, sha, outcome, number, terminalAt, createdAt],
    );
    const currentLinks = async () => {
      const [receipt] = await sql.unsafe(
        "select pg_current_snapshot()::text snapshot",
      );
      return await linksAt(receipt);
    };
    try {
      await sql.unsafe(
        `insert into telemetry.workspaces (id, slug, name)
         values ($1, $2, 'Frame projection fixture')`,
        [workspaceId, `projection-${workspaceId}`],
      );
      await sql.unsafe(
        `insert into telemetry.people (
           id, workspace_id, identity_key, display_name, email
         ) values ($1, $2, $3, 'Projected User', 'projected@e3group.ai')`,
        [personId, workspaceId, `projection-person-${personId}`],
      );
      await sql.unsafe(
        `insert into telemetry.sessions (
           id, workspace_id, person_id, collector_key, native_session_id,
           actor_role, role_version, started_at
         ) values
           ($1, $2, $3, 'projection-collector', 'projection-session',
            'primary', 'projection-role.v1', $6),
           ($4, $2, $3, 'projection-collector', 'projection-guardian',
            'guardian', 'projection-role.v1', $6),
           ($5, $2, $3, 'projection-collector', 'projection-worker',
            'worker', 'projection-role.v1', $6)`,
        [
          sessionId,
          workspaceId,
          personId,
          guardianSessionId,
          workerSessionId,
          bucketStart.toISOString(),
        ],
      );
      await sql.unsafe(
        `insert into telemetry.ingest_batches (
           id, workspace_id, person_id, collector_key, source_provider,
           source_kind, source_stream_key, generation_key, generation_seq,
           start_offset, end_offset, source_byte_count, source_sha256,
           storage_path, storage_encoding, stored_byte_count, stored_sha256,
           record_count, contract_version, first_occurred_at, last_occurred_at,
           committed_at
         ) values (
           $1, $2, $3, 'projection-collector', 'codex', 'rollout',
           'projection-stream', 'projection-generation', 0, 0, 3, 3, $4,
           $5, 'gzip', 1, $6, 3, 'sherlock.rollout-batch.v1', $7, $7, $8
         )`,
        [
          batchId,
          workspaceId,
          personId,
          "a".repeat(64),
          `projection-tests/${batchId}.jsonl.gz`,
          "b".repeat(64),
          observedAt.toISOString(),
          scmReceivedAt.toISOString(),
        ],
      );
      const nativeRows = await sql.unsafe(
        `insert into telemetry.native_records (
           workspace_id, batch_id, record_index, source_start_offset,
           source_end_offset, record_sha256, native_type,
           native_payload_type, occurred_at, parse_status
         ) values
           ($1, $2, 0, 0, 1, $3, 'event_msg', 'user_message', $4, 'ok'),
           ($1, $2, 1, 1, 2, $5, 'session_meta', 'session_meta', $4, 'ok'),
           ($1, $2, 2, 2, 3, $6, 'session_meta', 'session_meta', $4, 'ok')
         returning id::text id, record_index`,
        [
          workspaceId,
          batchId,
          "c".repeat(64),
          observedAt.toISOString(),
          "1".repeat(64),
          "2".repeat(64),
        ],
      );
      const sourceRecordId = (recordIndex) =>
        nativeRows.find((row) => row.record_index === recordIndex).id;
      await sql.unsafe(
        `insert into telemetry.session_scm (
           workspace_id, source_record_id, session_id, source_version,
           repository_full_name, commit_sha, observed_at, server_received_at
         ) values
           ($1, $2, $4, 'sherlock.github-scm.v1',
            'e3-solutions/sherlock', $5, $6, $7),
           ($1, $3, $4, 'sherlock.github-scm.v1',
            'e3-solutions/sherlock', $8, $6, $7)`,
        [
          workspaceId,
          sourceRecordId(1),
          sourceRecordId(2),
          sessionId,
          commitSha,
          observedAt.toISOString(),
          scmReceivedAt.toISOString(),
          secondCommitSha,
        ],
      );
      await appendLookup(commitSha);
      await appendLookup(secondCommitSha);
      const eventRows = await sql.unsafe(
        `insert into telemetry.events (
           workspace_id, session_id, source_record_id, normalizer_version,
           projection_index, source_priority, event_kind, event_subtype,
           actor_role, occurred_at, observed_at, server_received_at,
           native_item_id, message_role, message_origin, content_sha256,
           content_byte_size, content_excerpt
         ) values (
           $1, $2, $3, $4, 0, 100, 'message', 'user_message', 'primary',
           $5, $5, $5, $6, 'user', 'human', $7, 16, 'Projected prompt'
         ) returning id::text id`,
        [
          workspaceId,
          sessionId,
          sourceRecordId(0),
          NORMALIZER_VERSION,
          promptSourceAt.toISOString(),
          promptNativeItemId,
          "d".repeat(64),
        ],
      );
      const eventId = eventRows[0].id;
      const partialEventRows = await sql.unsafe(
        `insert into telemetry.events (
           workspace_id, session_id, source_record_id, normalizer_version,
           projection_index, source_priority, event_kind, event_subtype,
           actor_role, occurred_at, observed_at, server_received_at
         ) values ($1, $2, $3, $4, 1, 100, 'reasoning', 'reasoning',
                   'primary', $5, $5, $5)
         returning id::text id`,
        [
          workspaceId,
          sessionId,
          sourceRecordId(0),
          NORMALIZER_VERSION,
          partialActivityAt.toISOString(),
        ],
      );
      const partialEventId = partialEventRows[0].id;
      const roleEventRows = await sql.unsafe(
        `insert into telemetry.events (
           workspace_id, session_id, source_record_id, normalizer_version,
           projection_index, canonical_scope_key, logical_event_key,
           source_priority, event_kind, event_subtype, actor_role, occurred_at,
           observed_at, server_received_at
         ) values
           ($1, $2, $4, $5, 2, 'projection-guardian', 'same-activity', 100,
            'reasoning', 'reasoning', 'guardian', $6, $6, $6),
           ($1, $2, $4, $5, 3, 'projection-guardian', 'same-activity', 10,
            'reasoning', 'reasoning', 'worker', $7, $7, $7),
           ($1, $3, $4, $5, 4, null, null, 100,
            'reasoning', 'reasoning', 'worker', $8, $8, $8),
           ($1, $2, $4, $5, 5, null, null, 100,
            'reasoning', 'reasoning', 'guardian', $9, $9, $9)
         returning id::text id`,
        [
          workspaceId,
          guardianSessionId,
          workerSessionId,
          sourceRecordId(0),
          NORMALIZER_VERSION,
          new Date(bucketStart.getTime() + 2_000).toISOString(),
          new Date(bucketStart.getTime() + 2_500).toISOString(),
          new Date(bucketStart.getTime() + 3_000).toISOString(),
          newestGuardianAt.toISOString(),
        ],
      );
      const [
        guardianEvent,
        guardianLoserEvent,
        workerEvent,
        newestGuardianEvent,
      ] = roleEventRows;
      const receiptRows = await sql.unsafe(
         `insert into analytics.frame_projection_receipts (
           workspace_id, session_id, person_id, frame_version,
           covered_from, covered_through, through_event_id,
           source_event_count, source_state_sha256, request_generation,
           session_updated_at
         ) values (
           $1, $2, $3, $4, $5, $6, $7, 2, $8, 1,
           (select updated_at from telemetry.sessions
             where workspace_id = $1 and id = $2)
         )
         returning id::text id`,
        [
          workspaceId,
          sessionId,
          personId,
          FRAME_VERSION,
          bucketStart.toISOString(),
          partialRead.toISOString(),
          partialEventId,
          "e".repeat(64),
        ],
      );
      const guardianReceiptRows = await sql.unsafe(
        `insert into analytics.frame_projection_receipts (
           workspace_id, session_id, person_id, frame_version,
           covered_from, covered_through, through_event_id,
           source_event_count, source_state_sha256, request_generation,
           session_updated_at
         ) values (
           $1, $2, $3, $4, $5, $6, $7, 3, $8, 1,
           (select updated_at from telemetry.sessions
             where workspace_id = $1 and id = $2)
         ) returning id::text id`,
        [
          workspaceId,
          guardianSessionId,
          personId,
          FRAME_VERSION,
          bucketStart.toISOString(),
          partialRead.toISOString(),
          newestGuardianEvent.id,
          "1".repeat(64),
        ],
      );
      const workerReceiptRows = await sql.unsafe(
        `insert into analytics.frame_projection_receipts (
           workspace_id, session_id, person_id, frame_version,
           covered_from, covered_through, through_event_id,
           source_event_count, source_state_sha256, request_generation,
           session_updated_at
         ) values (
           $1, $2, $3, $4, $5, $6, $7, 1, $8, 1,
           (select updated_at from telemetry.sessions
             where workspace_id = $1 and id = $2)
         ) returning id::text id`,
        [
          workspaceId,
          workerSessionId,
          personId,
          FRAME_VERSION,
          bucketStart.toISOString(),
          partialRead.toISOString(),
          workerEvent.id,
          "2".repeat(64),
        ],
      );
      await sql.unsafe(
        `insert into analytics.frame_evidence_revisions (
           receipt_id, workspace_id, session_id, person_id, frame_version,
           evidence_kind, source_event_id, anchor_observed_at, observed_at,
           actor_role, event_kind, event_subtype, message_role, message_origin,
           prompt_identity, is_summary_candidate, is_tombstone
         ) values
           ($1, $2, $3, $4, $5, 'activity', $6, $7, $7, 'primary',
            'message', 'user_message', 'user', 'human', null, true, false),
           ($1, $2, $3, $4, $5, 'prompt', $6, $11, $7, 'primary',
            'message', 'user_message', 'user', 'human', $8, false, false),
           ($1, $2, $3, $4, $5, 'activity', $9, $10, $10, 'primary',
            'reasoning', 'reasoning', null, null, null, false, false)`,
        [
          receiptRows[0].id,
          workspaceId,
          sessionId,
          personId,
          FRAME_VERSION,
          eventId,
          observedAt.toISOString(),
          `native:${promptNativeItemId}`,
          partialEventId,
          partialActivityAt.toISOString(),
          promptSourceAt.toISOString(),
        ],
      );
      await sql.unsafe(
        `insert into analytics.frame_evidence_revisions (
           receipt_id, workspace_id, session_id, person_id, frame_version,
           evidence_kind, source_event_id, anchor_observed_at, observed_at,
           actor_role, event_kind, event_subtype, message_role, message_origin,
           prompt_identity, is_summary_candidate, is_tombstone
         ) values
           ($1, $2, $3, $4, $5, 'activity', $6, $9, $9, 'worker',
            'reasoning', 'reasoning', null, null, null, false, false),
           ($1, $2, $3, $4, $5, 'activity', $6, $9, $9, 'guardian',
            'reasoning', 'reasoning', null, null, null, false, false),
           ($1, $2, $3, $4, $5, 'activity', $7, $10, $10, 'worker',
            'reasoning', 'reasoning', null, null, null, false, true),
           ($13, $2, $8, $4, $5, 'activity', $11, $12, $12, 'worker',
            'reasoning', 'reasoning', null, null, null, false, false),
           ($1, $2, $3, $4, $5, 'activity', $14, $15, $15, 'guardian',
            'reasoning', 'reasoning', null, null, null, false, false)`,
        [
          guardianReceiptRows[0].id,
          workspaceId,
          guardianSessionId,
          personId,
          FRAME_VERSION,
          guardianEvent.id,
          guardianLoserEvent.id,
          workerSessionId,
          new Date(bucketStart.getTime() + 2_000).toISOString(),
          new Date(bucketStart.getTime() + 2_500).toISOString(),
          workerEvent.id,
          new Date(bucketStart.getTime() + 3_000).toISOString(),
          workerReceiptRows[0].id,
          newestGuardianEvent.id,
          newestGuardianAt.toISOString(),
        ],
      );

      // This worker is active in the ended bucket, but its only human summary
      // arrives in the read-time tail. The timeline preview must match the
      // interval's ended-day summary, not the later recent-activity window.
      const tailSummary = "Tail-only summary must stay out.";
      const [tailEvent] = await sql.unsafe(`insert into telemetry.events (
        workspace_id, session_id, source_record_id, normalizer_version,
        projection_index, source_priority, event_kind, event_subtype, actor_role,
        occurred_at, observed_at, server_received_at, message_role, message_origin,
        content_sha256, content_byte_size, content_excerpt
      ) values ($1,$2,$3,$4,6,100,'message','user_message','worker',$5,$5,$5,
        'user','human',$6,$7,$8) returning id::text id`, [workspaceId, workerSessionId,
        sourceRecordId(1), NORMALIZER_VERSION, partialActivityAt.toISOString(),
        "3".repeat(64), Buffer.byteLength(tailSummary), tailSummary]);
      const [tailReceipt] = await sql.unsafe(`insert into analytics.frame_projection_receipts (
        workspace_id, session_id, person_id, frame_version, covered_from, covered_through,
        through_event_id, source_event_count, source_state_sha256, request_generation, session_updated_at
      ) values ($1,$2,$3,$4,$5,$6,$7,2,$8,2,
        (select updated_at from telemetry.sessions where workspace_id=$1 and id=$2)) returning id::text id`,
      [workspaceId, workerSessionId, personId, FRAME_VERSION, bucketStart.toISOString(),
        partialRead.toISOString(), tailEvent.id, "3".repeat(64)]);
      await sql.unsafe(`insert into analytics.frame_evidence_revisions (
        receipt_id,workspace_id,session_id,person_id,frame_version,evidence_kind,source_event_id,
        anchor_observed_at,observed_at,actor_role,event_kind,event_subtype,message_role,message_origin,
        is_summary_candidate,is_tombstone
      ) values ($1,$2,$3,$4,$5,'activity',$6,$7,$7,'worker','message','user_message','user','human',true,false)`,
      [tailReceipt.id,workspaceId,workerSessionId,personId,FRAME_VERSION,tailEvent.id,partialActivityAt.toISOString()]);

      source = new DirectFlameSource({
        databaseUrl: DATABASE_URL,
        workspaceId,
        expectedEmailDomain: "e3group.ai",
      });
      const legacyDay = await source.fetchDay({ now: partialRead });
      const legacyInterval = await source.fetchInterval({
        personId,
        start: bucketStart.toISOString(),
        snapshot: legacyDay.snapshot,
        now: partialRead,
      });
      expect(legacyDay.snapshot).toMatch(/^v7\./);
      expect(legacyDay.latest).toBe(partialActivityAt.toISOString());
      expect(legacyDay.people[0].lastActivity).toBe(
        partialActivityAt.toISOString(),
      );

      await sql.unsafe(
        `insert into analytics.frame_projection_activations (
           workspace_id, frame_version
         ) values ($1, $2)`,
        [workspaceId, FRAME_VERSION],
      );
      const projectedDay = await source.fetchDay({ now: partialRead });
      const projectedInterval = await source.fetchInterval({
        personId,
        start: bucketStart.toISOString(),
        snapshot: projectedDay.snapshot,
        now: partialRead,
      });

      expect(projectedDay.snapshot).toMatch(/^v6\./);
      expect(projectedDay.people.map(({ overview, ...person }) => person)).toEqual(legacyDay.people);
      source.timelineOverviews = false;
      const countsOnlyDay = await source.fetchDay({ now: partialRead });
      source.timelineOverviews = true;
      const { snapshot: countsSnapshot, ...countsOnlyPayload } = countsOnlyDay;
      const { snapshot: _snapshot, people: projectedPeople, ...projectedMetadata } = projectedDay;
      expect(decodeSnapshotToken(countsSnapshot)).toMatchObject({
        read: partialRead,
        frameVersion: FRAME_VERSION,
      });
      expect(countsOnlyPayload).toEqual({
        ...projectedMetadata,
        people: projectedPeople.map(({ overview, ...person }) => person),
      });
      await expect(source.fetchInterval({
        personId,
        start: bucketStart.toISOString(),
        snapshot: countsSnapshot,
        now: partialRead,
      })).resolves.toMatchObject({ work: projectedInterval.work });

      const personOverview = projectedDay.people[0].overview;
      expect(personOverview).toBeDefined();
      expect(personOverview.summaries).not.toContain(tailSummary);
      expect(JSON.stringify(personOverview)).not.toContain("summary_event_id");
      const overviewBuckets = decodeFrameOverview(personOverview, {
        startMs: Date.parse(projectedDay.start), counts: projectedDay.people[0].buckets,
        automatedRuns: projectedDay.people[0].automatedRuns,
      });
      expect(overviewBuckets).not.toBeNull();
      const previewWork = overviewBuckets[bucketIndex(observedAt)];
      expect(previewWork.map(({ pullRequest, ...row }) => row)).toEqual(projectedInterval.work.map(({ pullRequest, firstAt, lastAt, summary, ...row }) => ({
        ...row, firstAtMs: Date.parse(firstAt), lastAtMs: Date.parse(lastAt),
        summary: summary === null ? null : previewSummary(summary), evidenceSource: null,
      })));
      expect(await source.authorizeFrameOverviews(projectedDay)).toBe(projectedDay);
      const rawOverviewRows = await source.transaction(tx => tx.unsafe(PROJECTION_FLAME_SQL, [
        workspaceId, projectedDay.start, new Date(Date.parse(projectedDay.start) + 86400000).toISOString(),
        FRAME_VERSION, partialRead.toISOString(), 'e3group.ai',
      ]));
      const otherRevision = rawOverviewRows.flatMap(row => row.work_rows)
        .find(row => row.session_id === workerSessionId).frame_revision_id;
      const wrongRevisionRows = Array.from(rawOverviewRows, row => ({ ...row,
        work_rows: row.work_rows.map(work => work.session_id === sessionId
          ? { ...work, frame_revision_id: otherRevision } : work),
      }));
      const wrongRevisionOverview = buildFrameOverview({
        personId, rows: wrongRevisionRows, counts: projectedDay.people[0].buckets,
        automatedRuns: projectedDay.people[0].automatedRuns,
        summaries: wrongRevisionRows[0].day_summaries,
      });
      expect(wrongRevisionOverview).not.toBeNull();
      expect((await source.authorizeFrameOverviews({ ...projectedDay,
        people: [{ ...projectedDay.people[0], overview: wrongRevisionOverview }],
      })).people[0].overview).toBeUndefined();
      const protectedSummary = getOverviewAuthorization(personOverview).summaryEventIds[0];
      const previewPolicy = `preview_private_${workspaceId.replaceAll("-", "")}`;
      const [securityBefore] = await sql.unsafe("select relrowsecurity from pg_class where oid = 'telemetry.events'::regclass");
      // Local schema intentionally has no product RLS until a privacy fixture installs it.
      // Enable it with a broad fixture policy, then restrict only this fixture's event.
      const permitPolicy = `${previewPolicy}_permit`;
      try {
        if (!securityBefore.relrowsecurity) {
          await sql.unsafe(`alter table telemetry.events enable row level security`);
          await sql.unsafe(`create policy ${permitPolicy} on telemetry.events for select to sherlock_reader using (true)`);
        }
        await sql.unsafe(`create policy ${previewPolicy} on telemetry.events as restrictive
          for select to sherlock_reader using (workspace_id <> '${workspaceId}'::uuid or id <> ${BigInt(protectedSummary)})`);
        const gated = await source.authorizeFrameOverviews(projectedDay);
        expect(gated.people[0].overview).toBeUndefined();
        expect(gated.people.map(({ overview, ...p }) => p)).toEqual(projectedDay.people.map(({ overview, ...p }) => p));
        expect(projectedDay.people[0].overview).toBe(personOverview);
      } finally {
        await sql.unsafe(`drop policy if exists ${previewPolicy} on telemetry.events`);
        if (!securityBefore.relrowsecurity) {
          await sql.unsafe(`drop policy if exists ${permitPolicy} on telemetry.events`);
          await sql.unsafe("alter table telemetry.events disable row level security");
        }
      }
      for (const table of ['telemetry.sessions', 'analytics.frame_evidence_revisions']) {
        const policy = `preview_revoke_${workspaceId.replaceAll('-', '')}`;
        const permit = `${policy}_permit`;
        const [before] = await sql.unsafe(`select relrowsecurity from pg_class where oid = '${table}'::regclass`);
        try {
          if (!before.relrowsecurity) {
            await sql.unsafe(`alter table ${table} enable row level security`);
            await sql.unsafe(`create policy ${permit} on ${table} for select to sherlock_reader using (true)`);
          }
          await sql.unsafe(`create policy ${policy} on ${table} as restrictive for select to sherlock_reader
            using (workspace_id <> '${workspaceId}'::uuid)`);
          const gated = await source.authorizeFrameOverviews(projectedDay);
          expect(gated.people[0].overview).toBeUndefined();
          expect(gated.people[0].buckets).toEqual(projectedDay.people[0].buckets);
          expect(projectedDay.people[0].overview).toBe(personOverview);
        } finally {
          await sql.unsafe(`drop policy if exists ${policy} on ${table}`);
          if (!before.relrowsecurity) {
            await sql.unsafe(`drop policy if exists ${permit} on ${table}`);
            await sql.unsafe(`alter table ${table} disable row level security`);
          }
        }
      }
      const [ownerBefore] = await sql.unsafe('select email from telemetry.people where workspace_id=$1 and id=$2', [workspaceId, personId]);
      try {
        await sql.unsafe("update telemetry.people set email='fixture@excluded.example' where workspace_id=$1 and id=$2", [workspaceId, personId]);
        const gated = await source.authorizeFrameOverviews(projectedDay);
        expect(gated.people[0].overview).toBeUndefined();
        expect(gated.people[0].buckets).toEqual(projectedDay.people[0].buckets);
      } finally {
        await sql.unsafe('update telemetry.people set email=$3 where workspace_id=$1 and id=$2', [workspaceId, personId, ownerBefore.email]);
      }
      const annotationRollback = new Error("annotation interpretation proof rollback");
      await expect(sql.begin(async (tx) => {
        await tx.unsafe(`insert into analytics.bonaparte_run_classifications
          (workspace_id, session_id, effective_start, effective_end, classification, reason, evidence_sha256, request_reference)
          values ($1, $2, $3, $4, 'automated_run', 'Synthetic supervisor evidence', $5, 'integration interpretation test')`,
          [workspaceId, sessionId, bucketStart.toISOString(), new Date(bucketStart.getTime() + BUCKET_MS).toISOString(), "d".repeat(64)]);
        const [{ visible }] = await tx.unsafe("select ((xmin::text::bigint + 1)::text || ':' || (xmin::text::bigint + 1)::text || ':')::pg_snapshot::text visible from analytics.bonaparte_run_classifications where workspace_id = $1 limit 1", [workspaceId]);
        await tx.unsafe("set local role sherlock_reader");
        for (const projected of [false, true]) {
          const start = projectedDay.start;
          const end = new Date(Date.parse(start) + 86400000).toISOString();
          const bucketEnd = new Date(bucketStart.getTime() + BUCKET_MS).toISOString();
          const args = projected
            ? [workspaceId, FRAME_VERSION, visible, personId, start, end, bucketStart.toISOString(), bucketEnd, "e3group.ai", 201]
            : [workspaceId, start, end, tx.array(NORMALIZER_VERSIONS), partialRead.toISOString(), visible, personId, bucketStart.toISOString(), bucketEnd, "e3group.ai", 201];
          const query = projected ? PROJECTION_INTERVAL_PROMPTS_SQL : INTERVAL_PROMPTS_SQL;
          const workQuery = projected ? PROJECTION_INTERVAL_WORK_SQL : INTERVAL_WORK_SQL;
          const body = Buffer.from(JSON.stringify(projected
            ? [visible, partialRead.toISOString(), FRAME_VERSION]
            : [visible, partialRead.toISOString()])).toString("base64url");
          const oldReceipt = decodeSnapshotToken(`${projected ? "v2" : "v4"}.${body}`);
          const newReceipt = decodeSnapshotToken(`${projected ? "v6" : "v5"}.${body}`);
          const oldPrompts = await tx.unsafe(classificationSnapshotQuery(query, oldReceipt), args);
          const newPrompts = await tx.unsafe(classificationSnapshotQuery(query, newReceipt), args);
          expect(oldPrompts).toHaveLength(1);
          expect(newPrompts).toHaveLength(0);
          const oldWork = await tx.unsafe(classificationSnapshotQuery(workQuery, oldReceipt), args);
          const newWork = await tx.unsafe(classificationSnapshotQuery(workQuery, newReceipt), args);
          const facts = (rows) => rows.map(({ session_id, semantic_role, event_count, first_at, last_at }) => ({ session_id, semantic_role, event_count, first_at, last_at }));
          expect(facts(newWork)).toEqual(facts(oldWork));
          expect(oldWork.some((row) => row.is_automated_run)).toBe(false);
          expect(newWork.some((row) => row.is_automated_run)).toBe(true);
        }
        throw annotationRollback;
      })).rejects.toBe(annotationRollback);

      expect(projectedDay.latest).toBe(partialActivityAt.toISOString());
      expect(projectedDay.people[0].lastActivity).toBe(
        partialActivityAt.toISOString(),
      );
      expect(projectedDay.people[0].total).toEqual([1, 1, 0]);
      expect(
        projectedDay.people[0].buckets[bucketIndex(observedAt)][3],
      ).toBe(1);
      expect(projectedInterval.work).toEqual(legacyInterval.work);
      expect(projectedInterval.prompts).toEqual(legacyInterval.prompts);
      expect(Object.fromEntries(projectedInterval.work.map(({ sessionId, role }) =>
        [sessionId, role]
      ))).toEqual({
        [sessionId]: "agent",
        [workerSessionId]: "subagent",
      });
      await expect(source.fetchWork({
        personId,
        start: bucketStart.toISOString(),
        sessionId: guardianSessionId,
        role: "subagent",
        snapshot: projectedDay.snapshot,
        limit: "10",
        now: partialRead,
      })).rejects.toMatchObject({ code: "flame_work_request_not_found" });
      const legacyWorker = await source.fetchWork({
        personId,
        start: bucketStart.toISOString(),
        sessionId: workerSessionId,
        role: "subagent",
        snapshot: legacyDay.snapshot,
        limit: "10",
        now: partialRead,
      });
      const projectedWorker = await source.fetchWork({
        personId,
        start: bucketStart.toISOString(),
        sessionId: workerSessionId,
        role: "subagent",
        snapshot: projectedDay.snapshot,
        limit: "10",
        now: partialRead,
      });
      expect(projectedWorker).toEqual({
        ...legacyWorker,
        snapshot: projectedDay.snapshot,
      });

      // A lookup cannot predate the server's receipt of the session fact.
      await appendLookup(commitSha, {
        terminalAt: new Date(observedAt.getTime() + 1_000),
      });
      await expect(currentLinks()).resolves.toEqual([]);

      await appendLookup(commitSha);
      await appendLookup(secondCommitSha, { number: 55 });
      await expect(currentLinks()).resolves.toEqual([]);

      await appendLookup(secondCommitSha);
      await appendLookup(commitSha, { outcome: "ambiguous", number: null });
      await expect(currentLinks()).resolves.toEqual([]);

      await appendLookup(commitSha, {
        terminalAt: new Date(observedAt.getTime() + 3_000),
        createdAt: new Date(partialRead.getTime() - 6 * 60 * 60_000 - 16 * 60_000),
      });

      await sql.unsafe(
        "update telemetry.people set github_id = 'sherlock-smoke' where workspace_id = $1 and id = $2",
        [workspaceId, personId],
      );
      expect((await source.authorizeFrameOverviews(projectedDay)).people[0].overview).toBeUndefined();
      for (const snapshot of [legacyDay.snapshot, projectedDay.snapshot]) {
        await expect(source.fetchWork({
          personId,
          start: bucketStart.toISOString(),
          sessionId,
          role: "agent",
          snapshot,
          now: partialRead,
        })).rejects.toMatchObject({ code: "flame_work_request_not_found" });
      }
      await sql.unsafe(
        "update telemetry.people set github_id = null where workspace_id = $1 and id = $2",
        [workspaceId, personId],
      );
      const projectedSnapshot = decodeSnapshotToken(projectedDay.snapshot);
      const planRows = await sql.begin(async (tx) => {
        await tx.unsafe("set local role sherlock_reader");
        await tx.unsafe("set local enable_seqscan = off");
        return await tx.unsafe(
          `explain (format json, costs off) ${PROJECTION_INTERVAL_WORK_SQL}`,
          [
            workspaceId,
            FRAME_VERSION,
            projectedSnapshot.snapshot,
            personId,
            projectedDay.start,
            new Date(
              new Date(projectedDay.start).getTime() + 24 * 60 * 60 * 1000,
            ).toISOString(),
            bucketStart.toISOString(),
            new Date(bucketStart.getTime() + BUCKET_MS).toISOString(),
            "e3group.ai",
            201,
          ],
        );
      });
      const rawPlan = Object.values(planRows[0])[0];
      const plan = typeof rawPlan === "string" ? JSON.parse(rawPlan) : rawPlan;
      const relations = collectPlanRelations(plan);
      const indexes = collectPlanIndexes(plan);
      expect(relations.has("frame_evidence_revisions")).toBe(true);
      expect(relations.has("frame_projection_receipts")).toBe(false);
      // Work summaries are read by their own query (COR-5727).
      expect(relations.has("events")).toBe(false);
      // Source-session RLS authorizes origin metadata once in its materialized
      // CTE. Projected activity itself must still avoid mutable session joins.
      expect(relations.has("bonaparte_run_classifications")).toBe(true);
      expect(collectPlanRelations(plan, new Set(), "CTE run_classifications").has("sessions")).toBe(false);
      expect(relations.has("native_records")).toBe(false);
      expect(relations.has("ingest_batches")).toBe(false);
      expect([...indexes].some((name) =>
        name.startsWith("frame_evidence_revisions_")
      )).toBe(true);
      const bucketEndIso = new Date(bucketStart.getTime() + BUCKET_MS).toISOString();
      const [summaryPlanRows, promptPlanRows] = await sql.begin(async (tx) => {
        await tx.unsafe("set local role sherlock_reader");
        await tx.unsafe("set local enable_seqscan = off");
        return [
          await tx.unsafe(
            `explain (format json, costs off) ${PROJECTION_INTERVAL_SUMMARIES_SQL}`,
            [
              workspaceId,
              FRAME_VERSION,
              projectedSnapshot.snapshot,
              personId,
              projectedDay.start,
              new Date(
                new Date(projectedDay.start).getTime() + 24 * 60 * 60 * 1000,
              ).toISOString(),
              tx.array([sessionId]),
              "e3group.ai",
            ],
          ),
          await tx.unsafe(
            `explain (format json, costs off) ${PROJECTION_INTERVAL_PROMPTS_SQL}`,
            [
              workspaceId,
              FRAME_VERSION,
              projectedSnapshot.snapshot,
              personId,
              projectedDay.start,
              new Date(
                new Date(projectedDay.start).getTime() + 24 * 60 * 60 * 1000,
              ).toISOString(),
              bucketStart.toISOString(),
              bucketEndIso,
              "e3group.ai",
              201,
            ],
          ),
        ];
      });
      const planOf = (rows) => {
        const value = Object.values(rows[0])[0];
        return typeof value === "string" ? JSON.parse(value) : value;
      };
      const summaryIndexes = collectPlanIndexes(planOf(summaryPlanRows));
      // Small fixtures may pick either person-leading revision index here.
      expect([...summaryIndexes].some((name) =>
        name.startsWith("frame_evidence_revisions_")
      )).toBe(true);
      expect([...summaryIndexes].some((name) => name.startsWith("events_"))).toBe(true);
      // The person-scoped anchor arm must not walk the person-leading reader
      // index without a time bound (COR-5727).
      const anchorWindowPlan = findPlanSubplan(
        planOf(promptPlanRows), "CTE prompt_anchor_window",
      );
      expect(anchorWindowPlan).not.toBeNull();
      // Production uses frame_evidence_revisions_window_idx here; small
      // fixtures may pick another index, but never the unbounded reader index.
      const anchorIndexes = collectPlanIndexes(anchorWindowPlan);
      expect(anchorIndexes.has("frame_evidence_revisions_reader_idx")).toBe(false);

      const secondEventRows = await sql.unsafe(
        `insert into telemetry.events (
           workspace_id, session_id, source_record_id, normalizer_version,
           projection_index, source_priority, event_kind, event_subtype,
           actor_role, occurred_at, observed_at, server_received_at
         ) values ($1, $2, $3, $4, 6, 100, 'reasoning', 'reasoning',
                   'primary', $5, $5, $5)
         returning id::text id`,
        [
          workspaceId,
          sessionId,
          sourceRecordId(0),
          NORMALIZER_VERSION,
          new Date(observedAt.getTime() + 500).toISOString(),
        ],
      );
      const secondReceiptRows = await sql.unsafe(
         `insert into analytics.frame_projection_receipts (
           workspace_id, session_id, person_id, frame_version,
           covered_from, covered_through, through_event_id,
           source_event_count, source_state_sha256, request_generation,
           session_updated_at
         ) values (
           $1, $2, $3, $4, $5, $6, $7, 3, $8, 2,
           (select updated_at from telemetry.sessions
             where workspace_id = $1 and id = $2)
         )
         returning id::text id`,
        [
          workspaceId,
          sessionId,
          personId,
          FRAME_VERSION,
          bucketStart.toISOString(),
          partialRead.toISOString(),
          secondEventRows[0].id,
          "f".repeat(64),
        ],
      );
      await sql.unsafe(
        `insert into analytics.frame_evidence_revisions (
           receipt_id, workspace_id, session_id, person_id, frame_version,
           evidence_kind, source_event_id, anchor_observed_at, observed_at,
           actor_role, event_kind, event_subtype, message_role, message_origin,
           prompt_identity, is_summary_candidate, is_tombstone
         ) values ($1, $2, $3, $4, $5, 'prompt', $6, $7, $9, 'primary',
                   'message', 'user_message', 'user', 'human', $8, false, true)`,
        [
          secondReceiptRows[0].id,
          workspaceId,
          sessionId,
          personId,
          FRAME_VERSION,
          eventId,
          promptSourceAt.toISOString(),
          `native:${promptNativeItemId}`,
          observedAt.toISOString(),
        ],
      );

      const oldSnapshotInterval = await source.fetchInterval({
        personId,
        start: bucketStart.toISOString(),
        snapshot: projectedDay.snapshot,
        now: partialRead,
      });
      const newDay = await source.fetchDay({ now: partialRead });
      const newInterval = await source.fetchInterval({
        personId,
        start: bucketStart.toISOString(),
        snapshot: newDay.snapshot,
        now: partialRead,
      });
      expect(oldSnapshotInterval.prompts).toHaveLength(1);
      expect(newInterval.prompts).toEqual([]);
      expect(oldSnapshotInterval.work[0].pullRequest?.number).toBe(54);
      expect(newInterval.work[0]).not.toHaveProperty("pullRequest");
    } finally {
      if (source) await source.close();
      await sql.unsafe(
        "delete from analytics.frame_projection_activations where workspace_id = $1",
        [workspaceId],
      ).catch(() => undefined);
      await sql.unsafe(
        "delete from analytics.frame_evidence_revisions where workspace_id = $1",
        [workspaceId],
      ).catch(() => undefined);
      await sql.unsafe(
        "delete from analytics.frame_projection_receipts where workspace_id = $1",
        [workspaceId],
      ).catch(() => undefined);
      try {
        await cleanup(sql, workspaceId);
      } finally {
        await sql.end({ timeout: 5 });
      }
    }
  }, 30_000);

  it("shows Claude primary and subagent transcript evidence throughout the Flame API", async () => {
    const workspaceId = crypto.randomUUID();
    const personId = crypto.randomUUID();
    const primarySessionId = crypto.randomUUID();
    const workerSessionId = crypto.randomUUID();
    const primaryBatchId = crypto.randomUUID();
    const workerBatchId = crypto.randomUUID();
    const collectorKey = `claude-${workspaceId}`;
    const sql = postgres(DATABASE_URL, { max: 1, prepare: false });
    let source;
    const now = new Date();
    const bucketStartDate = new Date(
      Math.floor(now.getTime() / BUCKET_MS) * BUCKET_MS - BUCKET_MS,
    );
    const at = (milliseconds) =>
      new Date(bucketStartDate.getTime() + milliseconds).toISOString();

    const eventFixtures = [{
      batchId: primaryBatchId,
      sessionId: primarySessionId,
      recordIndex: 0,
      at: at(500),
      nativeType: "user",
      subtype: "user_message",
      actorRole: "primary",
      messageRole: "user",
      messageOrigin: "system",
      excerpt: "Injected system context",
    }, {
      batchId: primaryBatchId,
      sessionId: primarySessionId,
      recordIndex: 1,
      at: at(1_000),
      nativeType: "user",
      subtype: "user_message",
      actorRole: "primary",
      messageRole: "user",
      messageOrigin: "human",
      excerpt: "Review the ingestion path",
    }, {
      batchId: primaryBatchId,
      sessionId: primarySessionId,
      recordIndex: 2,
      at: at(2_000),
      nativeType: "assistant",
      subtype: "message",
      actorRole: "primary",
      messageRole: "assistant",
      messageOrigin: "worker",
      excerpt: "I will inspect it.",
    }, {
      batchId: primaryBatchId,
      sessionId: primarySessionId,
      recordIndex: 3,
      at: at(3_000),
      nativeType: "assistant",
      subtype: "tool_use",
      actorRole: "primary",
      eventKind: "tool_call",
      toolCallId: "claude-tool-1",
    }, {
      batchId: workerBatchId,
      sessionId: workerSessionId,
      recordIndex: 0,
      at: at(4_000),
      nativeType: "user",
      subtype: "user_message",
      actorRole: "worker",
      messageRole: "user",
      messageOrigin: "parent_agent",
      excerpt: "Check the dashboard query",
    }, {
      batchId: workerBatchId,
      sessionId: workerSessionId,
      recordIndex: 1,
      at: at(5_000),
      nativeType: "assistant",
      subtype: "message",
      actorRole: "worker",
      messageRole: "assistant",
      messageOrigin: "worker",
      excerpt: "The query needs both providers.",
    }];

    try {
      await sql.unsafe(
        `insert into telemetry.workspaces (id, slug, name)
         values ($1, $2, 'Claude dashboard fixture')`,
        [workspaceId, `claude-${workspaceId}`],
      );
      await sql.unsafe(
        `insert into telemetry.people (
           id, workspace_id, identity_key, display_name, email
         ) values ($1, $2, $3, 'Claude User', 'claude@e3group.ai')`,
        [personId, workspaceId, `claude-person-${personId}`],
      );
      await sql.unsafe(
        `insert into telemetry.sessions (
           id, workspace_id, person_id, collector_key, native_session_id,
           parent_session_id, parent_native_session_id, actor_role,
           role_version, started_at
         ) values
           ($1, $3, $4, $5, 'claude-primary', null, null, 'primary',
            'sherlock.claude-code-role.v1', $6),
           ($2, $3, $4, $5, 'claude-worker', $1, 'claude-primary', 'worker',
            'sherlock.claude-code-role.v1', $6)`,
        [
          primarySessionId,
          workerSessionId,
          workspaceId,
          personId,
          collectorKey,
          bucketStartDate.toISOString(),
        ],
      );
      for (const [batchId, stream, nativeSessionId, parentId, recordCount] of [[
        primaryBatchId,
        "primary-stream",
        "claude-primary",
        null,
        4,
      ], [
        workerBatchId,
        "worker-stream",
        "claude-worker",
        "claude-primary",
        2,
      ]]) {
        await sql.unsafe(
          `insert into telemetry.ingest_batches (
             id, workspace_id, person_id, collector_key,
             observed_native_session_id, observed_parent_native_session_id,
             source_provider, source_kind, source_stream_key, generation_key,
             generation_seq, start_offset, end_offset, source_byte_count,
             source_sha256, storage_path, storage_encoding, stored_byte_count,
             stored_sha256, record_count, contract_version
           ) values (
             $1, $2, $3, $4, $5, $6, 'claude_code', 'transcript', $7,
             'fixture-generation', 0, 0, $8, $8, repeat('a', 64), $9,
             'identity', $8, repeat('b', 64), $10, 'sherlock.rollout-batch.v1'
           )`,
          [
            batchId,
            workspaceId,
            personId,
            collectorKey,
            nativeSessionId,
            parentId,
            stream,
            recordCount * 100,
            `fixture/${batchId}`,
            recordCount,
          ],
        );
      }
      for (const fixture of eventFixtures) {
        const [record] = await sql.unsafe(
          `insert into telemetry.native_records (
             workspace_id, batch_id, record_index, source_start_offset,
             source_end_offset, record_sha256, native_type, parse_status
           ) values (
             $1, $2, $3, $4, $5, repeat('c', 64),
             $6,
             'ok'
           ) returning id`,
          [
            workspaceId,
            fixture.batchId,
            fixture.recordIndex,
            fixture.recordIndex * 100,
            fixture.recordIndex * 100 + 100,
            fixture.nativeType,
          ],
        );
        const content = fixture.excerpt ?? null;
        await sql.unsafe(
          `insert into telemetry.events (
             workspace_id, session_id, source_record_id, normalizer_version,
             projection_index, canonical_scope_key, logical_event_key,
             source_priority, event_kind, event_subtype, actor_role,
             occurred_at, observed_at, server_received_at, native_item_id,
             tool_call_id, message_role, message_origin, content_sha256,
             content_byte_size, content_excerpt
           ) values (
             $1, $2, $3, $4, 0, $5, $6, 100, $7, $8, $9,
             $10, $10, $10, $11, $12, $13, $14,
             case when $15::text is null then null else repeat('d', 64) end,
             case when $15::text is null then null else octet_length($15::text) end,
             $15
           )`,
          [
            workspaceId,
            fixture.sessionId,
            record.id,
            CLAUDE_NORMALIZER_VERSION,
            `session:${fixture.sessionId}`,
            `claude:${fixture.subtype}:${fixture.sessionId}:${fixture.recordIndex}`,
            fixture.eventKind ?? "message",
            fixture.subtype,
            fixture.actorRole,
            fixture.at,
            crypto.randomUUID(),
            fixture.toolCallId ?? null,
            fixture.messageRole ?? null,
            fixture.messageOrigin ?? null,
            content,
          ],
        );
      }

      source = new DirectFlameSource({
        databaseUrl: DATABASE_URL,
        workspaceId,
        expectedEmailDomain: "e3group.ai",
      });
      const payload = await source.fetchDay({ now });
      const person = payload.people[0];
      const bucketStart = bucketStartDate.toISOString();
      const payloadStart = new Date(payload.start).getTime();
      const bucket = person.buckets[
        Math.floor((bucketStartDate.getTime() - payloadStart) / BUCKET_MS)
      ];

      expect(person.total).toEqual([1, 1, 0]);
      expect(bucket).toEqual([1, 1, 0, 1]);

      const interval = await source.fetchInterval({
        personId,
        start: bucketStart,
        snapshot: payload.snapshot,
      });
      expect(interval.work).toEqual([
        expect.objectContaining({
          sessionId: primarySessionId,
          role: "agent",
          eventCount: 4,
          summary: "Review the ingestion path",
        }),
        expect.objectContaining({
          sessionId: workerSessionId,
          role: "subagent",
          eventCount: 2,
          summary: "Check the dashboard query",
        }),
      ]);

      const detail = await source.fetchWork({
        personId,
        start: bucketStart,
        sessionId: primarySessionId,
        role: "agent",
        snapshot: payload.snapshot,
        limit: "10",
      });
      expect(detail.eventCount).toBe(4);
      expect(detail.items.map(({ role, content }) => [role, content])).toEqual([
        ["user", "Review the ingestion path"],
        ["assistant", "I will inspect it."],
      ]);
    } finally {
      if (source) await source.close();
      try {
        await cleanup(sql, workspaceId);
      } finally {
        await sql.end({ timeout: 5 });
      }
    }
  }, 30_000);

  it("excludes copied pre-start history and guardian winners after canonical selection", async () => {
    const workspaceId = crypto.randomUUID();
    const personId = crypto.randomUUID();
    const batchId = crypto.randomUUID();
    const primarySessionId = crypto.randomUUID();
    const copiedOnlySessionId = crypto.randomUUID();
    const recentCopiedSessionId = crypto.randomUUID();
    const mixedChildSessionId = crypto.randomUUID();
    const workerSessionId = crypto.randomUUID();
    const boundarySessionId = crypto.randomUUID();
    const canonicalSessionId = crypto.randomUUID();
    const unknownRootSessionId = crypto.randomUUID();
    const automationSessionId = crypto.randomUUID();
    const sql = postgres(DATABASE_URL, { max: 1, prepare: false });
    let source;

    const events = [
      {
        sessionId: primarySessionId,
        actorRole: "primary",
        envelopeAt: "2026-08-18T10:10:00.000Z",
        nativeAt: "2026-08-18T10:10:00.000Z",
      },
      {
        sessionId: copiedOnlySessionId,
        actorRole: "worker",
        envelopeAt: "2026-08-18T11:01:00.000Z",
        nativeAt: "2026-08-18T10:20:00.000Z",
      },
      {
        sessionId: recentCopiedSessionId,
        actorRole: "worker",
        envelopeAt: "2026-08-18T12:02:00.000Z",
        nativeAt: "2026-08-18T12:00:00.000Z",
      },
      {
        sessionId: mixedChildSessionId,
        actorRole: "unknown",
        envelopeAt: "2026-08-18T11:02:00.000Z",
        nativeAt: "2026-08-18T10:30:00.000Z",
      },
      {
        sessionId: mixedChildSessionId,
        actorRole: "unknown",
        envelopeAt: "2026-08-18T11:10:00.000Z",
      },
      {
        sessionId: workerSessionId,
        actorRole: "worker",
        envelopeAt: "2026-08-18T11:05:00.000Z",
      },
      {
        sessionId: boundarySessionId,
        actorRole: "guardian",
        envelopeAt: "2026-08-18T10:40:00.001Z",
        nativeAt: "2026-08-18T10:40:00.000Z",
        canonicalScopeKey: "guardian-session",
        logicalEventKey: "guardian-wins",
        sourcePriority: 100,
      },
      {
        sessionId: boundarySessionId,
        actorRole: "worker",
        envelopeAt: "2026-08-18T10:40:01.000Z",
        canonicalScopeKey: "guardian-session",
        logicalEventKey: "guardian-wins",
        sourcePriority: 10,
      },
      {
        sessionId: canonicalSessionId,
        actorRole: "primary",
        envelopeAt: "2026-08-18T11:03:00.000Z",
        nativeAt: "2026-08-18T10:50:00.000Z",
        canonicalScopeKey: "canonical-session",
        logicalEventKey: "same-semantic-event",
        sourcePriority: 100,
      },
      {
        sessionId: canonicalSessionId,
        actorRole: "primary",
        envelopeAt: "2026-08-18T11:20:00.000Z",
        canonicalScopeKey: "canonical-session",
        logicalEventKey: "same-semantic-event",
        sourcePriority: 10,
      },
      {
        sessionId: unknownRootSessionId,
        actorRole: "unknown",
        envelopeAt: "2026-08-18T11:30:00.000Z",
      },
      {
        sessionId: automationSessionId,
        actorRole: "automation",
        envelopeAt: "2026-08-18T11:40:00.000Z",
      },
    ];

    try {
      await sql.unsafe(
        `insert into telemetry.workspaces (id, slug, name)
         values ($1, $2, $3)`,
        [workspaceId, `flame-${workspaceId}`, "Flame boundary fixture"],
      );
      await sql.unsafe(
        `insert into telemetry.people (id, workspace_id, identity_key, display_name, email)
         values ($1, $2, $3, $4, 'boundary@e3group.ai')`,
        [personId, workspaceId, `person-${personId}`, "Boundary Person"],
      );

      const sessions = [
        [primarySessionId, "primary", "2026-08-18T10:00:00.000Z", null],
        [copiedOnlySessionId, "worker", "2026-08-18T11:00:00.000Z", primarySessionId],
        [recentCopiedSessionId, "worker", "2026-08-18T12:01:00.000Z", primarySessionId],
        [mixedChildSessionId, "unknown", "2026-08-18T11:00:00.000Z", primarySessionId],
        [workerSessionId, "worker", "2026-08-18T11:00:00.000Z", primarySessionId],
        [boundarySessionId, "guardian", "2026-08-18T10:40:00.000500Z", primarySessionId],
        [canonicalSessionId, "primary", "2026-08-18T11:00:00.000Z", null],
        [unknownRootSessionId, "unknown", "2026-08-18T11:00:00.000Z", null],
        [automationSessionId, "automation", "2026-08-18T11:00:00.000Z", null],
      ];
      for (const [sessionId, actorRole, startedAt, parentSessionId] of sessions) {
        await sql.unsafe(
          `insert into telemetry.sessions (
             id, workspace_id, person_id, collector_key, native_session_id,
             parent_session_id, actor_role, role_version, started_at
           ) values ($1, $2, $3, 'fixture', $4, $5, $6, 'fixture.v1', $7)`,
          [sessionId, workspaceId, personId, sessionId, parentSessionId, actorRole, startedAt],
        );
      }

      await sql.unsafe(
        `insert into telemetry.ingest_batches (
           id, workspace_id, person_id, collector_key, source_kind,
           source_stream_key, generation_key, generation_seq, start_offset,
           end_offset, source_byte_count, source_sha256, storage_path,
           storage_encoding, stored_byte_count, stored_sha256, record_count,
           contract_version
         ) values (
           $1, $2, $3, 'fixture', 'rollout', $4, 'fixture-generation', 0, 0,
           900, 900, repeat('a', 64), $5, 'identity', 900, repeat('b', 64), $6,
           'fixture.v1'
         )`,
        [
          batchId,
          workspaceId,
          personId,
          `stream-${batchId}`,
          `fixture/${batchId}`,
          events.length,
        ],
      );

      for (const [index, event] of events.entries()) {
        const [record] = await sql.unsafe(
          `insert into telemetry.native_records (
             workspace_id, batch_id, record_index, source_start_offset,
             source_end_offset, record_sha256, parse_status
           ) values ($1, $2, $3, $4, $5, repeat('c', 64), 'ok')
           returning id`,
          [workspaceId, batchId, index, index * 10, index * 10 + 10],
        );
        await sql.unsafe(
          `insert into telemetry.events (
             workspace_id, session_id, source_record_id, normalizer_version,
             projection_index, canonical_scope_key, logical_event_key,
             source_priority, event_kind, actor_role, occurred_at, observed_at,
             server_received_at, native_item_id
           ) values (
             $1, $2, $3, $4, 0, $5, $6, $7, 'tool_call', $8, $9, $9, $9, $10
           )`,
          [
            workspaceId,
            event.sessionId,
            record.id,
            NORMALIZER_VERSION,
            event.canonicalScopeKey ?? null,
            event.logicalEventKey ?? null,
            event.sourcePriority ?? 50,
            event.actorRole,
            event.envelopeAt,
            event.nativeAt ? nativeItemId(new Date(event.nativeAt)) : null,
          ],
        );
      }

      source = new DirectFlameSource({
        databaseUrl: DATABASE_URL,
        workspaceId,
        expectedEmailDomain: "e3group.ai",
      });
      const payload = await source.fetchDay({ now: FIXED_NOW });
      const person = payload.people[0];

      expect(payload.people).toHaveLength(1);
      expect(payload.latest).toBe("2026-08-18T11:30:00.000Z");
      expect(person.total).toEqual([1, 2, 1]);
      expect(person.lastActivity).toBe("2026-08-18T11:30:00.000Z");
      expect(person.activeSeconds).toBe(2_400);
      expect(person.buckets[bucketIndex(new Date("2026-08-18T10:10:00.000Z"))])
        .toEqual([1, 0, 0, 0]);
      expect(person.buckets[bucketIndex(new Date("2026-08-18T10:20:00.000Z"))])
        .toEqual([0, 0, 0, 0]);
      expect(person.buckets[bucketIndex(new Date("2026-08-18T10:30:00.000Z"))])
        .toEqual([0, 0, 0, 0]);
      expect(person.buckets[bucketIndex(new Date("2026-08-18T10:40:00.000Z"))])
        .toEqual([0, 0, 0, 0]);
      expect(person.buckets[bucketIndex(new Date("2026-08-18T10:50:00.000Z"))])
        .toEqual([0, 0, 0, 0]);
      expect(person.buckets[bucketIndex(new Date("2026-08-18T11:00:00.000Z"))])
        .toEqual([0, 1, 0, 0]);
      expect(person.buckets[bucketIndex(new Date("2026-08-18T11:10:00.000Z"))])
        .toEqual([0, 1, 0, 0]);
      expect(person.buckets[bucketIndex(new Date("2026-08-18T11:20:00.000Z"))])
        .toEqual([0, 0, 0, 0]);
      expect(person.buckets[bucketIndex(new Date("2026-08-18T11:30:00.000Z"))])
        .toEqual([0, 0, 1, 0]);
      expect(person.buckets[bucketIndex(new Date("2026-08-18T11:40:00.000Z"))])
        .toEqual([0, 0, 0, 0]);
      expect(person.buckets[bucketIndex(new Date("2026-08-18T12:00:00.000Z"))])
        .toEqual([0, 0, 0, 0]);

      const guardianInterval = await source.fetchInterval({
        personId,
        start: "2026-08-18T10:40:00.000Z",
        snapshot: payload.snapshot,
        now: FIXED_NOW,
      });
      expect(guardianInterval.work).toEqual([]);
      await expect(source.fetchWork({
        personId,
        start: "2026-08-18T10:40:00.000Z",
        sessionId: boundarySessionId,
        role: "subagent",
        snapshot: payload.snapshot,
        limit: "10",
        now: FIXED_NOW,
      })).rejects.toMatchObject({ code: "flame_work_request_not_found" });

      const canonicalLoserInterval = await source.fetchInterval({
        personId,
        start: "2026-08-18T11:20:00.000Z",
        snapshot: payload.snapshot,
        now: FIXED_NOW,
      });
      expect(canonicalLoserInterval.work).toEqual([]);
    } finally {
      if (source) await source.close();
      try {
        await cleanup(sql, workspaceId);
      } finally {
        await sql.end({ timeout: 5 });
      }
    }
  }, 30_000);

  it("preserves ambiguous representation partners across a frame boundary", async () => {
    const workspaceId = crypto.randomUUID();
    const personId = crypto.randomUUID();
    const sessionId = crypto.randomUUID();
    const batchId = crypto.randomUUID();
    const frameStart = new Date("2026-08-18T11:20:00.000Z");
    const sql = postgres(DATABASE_URL, { max: 1, prepare: false });
    const content = "Boundary assistant response";
    const contentHash = "d".repeat(64);
    const representations = [{
      kind: "agent_message",
      subtype: "agent_message",
      nativeType: "event_msg",
      payloadType: "agent_message",
      at: new Date(frameStart.getTime() + 50),
      nativeItemId: null,
    }, {
      kind: "message",
      subtype: "message",
      nativeType: "response_item",
      payloadType: "message",
      at: new Date(frameStart.getTime() - 2_900),
      nativeItemId: nativeItemId(new Date(frameStart.getTime() - 2_900)),
    }, {
      kind: "agent_message",
      subtype: "agent_message",
      nativeType: "event_msg",
      payloadType: "agent_message",
      at: new Date(frameStart.getTime() - 5_850),
      nativeItemId: null,
    }];
    let source;

    try {
      await sql.unsafe(
        `insert into telemetry.workspaces (id, slug, name) values ($1, $2, $3)`,
        [workspaceId, `boundary-${workspaceId}`, "Representation boundary fixture"],
      );
      await sql.unsafe(
        `insert into telemetry.people (id, workspace_id, identity_key, display_name, email)
         values ($1, $2, $3, 'Boundary Person', 'boundary@e3group.ai')`,
        [personId, workspaceId, `person-${personId}`],
      );
      await sql.unsafe(
        `insert into telemetry.sessions (
           id, workspace_id, person_id, collector_key, native_session_id,
           actor_role, role_version, started_at
         ) values ($1, $2, $3, 'fixture', $4, 'primary', 'fixture.v1', $5)`,
        [
          sessionId, workspaceId, personId, sessionId,
          new Date(frameStart.getTime() - 10_000).toISOString(),
        ],
      );
      await sql.unsafe(
        `insert into telemetry.ingest_batches (
           id, workspace_id, person_id, collector_key, source_kind,
           source_stream_key, generation_key, generation_seq, start_offset,
           end_offset, source_byte_count, source_sha256, storage_path,
           storage_encoding, stored_byte_count, stored_sha256, record_count,
           contract_version
         ) values (
           $1, $2, $3, 'fixture', 'rollout', $4, 'fixture-generation', 0, 0,
           300, 300, repeat('a', 64), $5, 'identity', 300, repeat('b', 64), 3,
           'fixture.v1'
         )`,
        [batchId, workspaceId, personId, `stream-${batchId}`, `fixture/${batchId}`],
      );

      for (const [index, representation] of representations.entries()) {
        const [record] = await sql.unsafe(
          `insert into telemetry.native_records (
             workspace_id, batch_id, record_index, source_start_offset,
             source_end_offset, record_sha256, parse_status,
             native_type, native_payload_type
           ) values ($1, $2, $3, $4, $5, $6, 'ok', $7, $8)
           returning id`,
          [
            workspaceId, batchId, index, index * 100, index * 100 + 100,
            String(index + 5).repeat(64), representation.nativeType,
            representation.payloadType,
          ],
        );
        await sql.unsafe(
          `insert into telemetry.events (
             workspace_id, session_id, source_record_id, normalizer_version,
             projection_index, source_priority, event_kind, event_subtype,
             actor_role, occurred_at, observed_at, server_received_at,
             native_item_id, message_role, content_sha256, content_byte_size,
             content_excerpt
           ) values (
             $1, $2, $3, $4, 0, 100, $5, $6, 'primary', $7, $7, $7,
             $8, 'assistant', $9, $10, $11
           )`,
          [
            workspaceId, sessionId, record.id, NORMALIZER_VERSION,
            representation.kind, representation.subtype, representation.at.toISOString(),
            representation.nativeItemId, contentHash,
            Buffer.byteLength(content, "utf8"), content,
          ],
        );
      }

      source = new DirectFlameSource({
        databaseUrl: DATABASE_URL,
        workspaceId,
        expectedEmailDomain: "e3group.ai",
      });
      const day = await source.fetchDay({ now: FIXED_NOW });
      expect(day.people[0].buckets[bucketIndex(frameStart)].slice(0, 3)).toEqual([1, 0, 0]);

      const interval = await source.fetchInterval({
        personId,
        start: frameStart.toISOString(),
        snapshot: day.snapshot,
        now: FIXED_NOW,
      });
      expect(interval.work).toEqual([expect.objectContaining({
        id: `${sessionId}:agent`,
        sessionId,
        role: "agent",
        eventCount: 1,
      })]);

      const detail = await source.fetchWork({
        personId,
        start: frameStart.toISOString(),
        sessionId,
        role: "agent",
        snapshot: day.snapshot,
        now: FIXED_NOW,
      });
      expect(detail.items).toEqual([expect.objectContaining({
        role: "assistant",
        content,
      })]);
    } finally {
      if (source) await source.close();
      try {
        await cleanup(sql, workspaceId);
      } finally {
        await sql.end({ timeout: 5 });
      }
    }
  }, 30_000);

  it("returns exactly three canonical human prompts without copied worker context", async () => {
    const workspaceId = crypto.randomUUID();
    const personId = crypto.randomUUID();
    const batchId = crypto.randomUUID();
    const primarySessionId = crypto.randomUUID();
    const workerSessionId = crypto.randomUUID();
    const sql = postgres(DATABASE_URL, { max: 1, prepare: false });
    const frameStart = new Date("2026-08-18T11:20:00.000Z");
    const promptContents = [
      "Trace the interval timeout",
      "Keep the prompt identities source-backed",
      "Show exactly three human prompts",
    ];
    let source;

    try {
      await sql.unsafe(
        `insert into telemetry.workspaces (id, slug, name) values ($1, $2, $3)`,
        [workspaceId, `prompt-${workspaceId}`, "Prompt identity fixture"],
      );
      await sql.unsafe(
        `insert into telemetry.people (id, workspace_id, identity_key, display_name, email)
         values ($1, $2, $3, 'Prompt Person', 'prompt@e3group.ai')`,
        [personId, workspaceId, `person-${personId}`],
      );
      await sql.unsafe(
        `insert into telemetry.sessions (
           id, workspace_id, person_id, collector_key, native_session_id,
           actor_role, role_version, started_at
         ) values ($1, $2, $3, 'fixture', $4, 'primary', 'fixture.v1', $5)`,
        [
          primarySessionId, workspaceId, personId, primarySessionId,
          frameStart.toISOString(),
        ],
      );
      await sql.unsafe(
        `insert into telemetry.sessions (
           id, workspace_id, person_id, collector_key, native_session_id,
           parent_session_id, actor_role, role_version, started_at
         ) values ($1, $2, $3, 'fixture', $4, $5, 'worker', 'fixture.v1', $6)`,
        [
          workerSessionId, workspaceId, personId, workerSessionId,
          primarySessionId, frameStart.toISOString(),
        ],
      );
      await sql.unsafe(
        `insert into telemetry.ingest_batches (
           id, workspace_id, person_id, collector_key, source_kind,
           source_stream_key, generation_key, generation_seq, start_offset,
           end_offset, source_byte_count, source_sha256, storage_path,
           storage_encoding, stored_byte_count, stored_sha256, record_count,
           contract_version
         ) values (
           $1, $2, $3, 'fixture', 'rollout', $4, 'fixture-generation', 0, 0,
           400, 400, repeat('a', 64), $5, 'identity', 400, repeat('b', 64), 4,
           'fixture.v1'
         )`,
        [batchId, workspaceId, personId, `stream-${batchId}`, `fixture/${batchId}`],
      );

      const promptEvents = [
        ...promptContents.map((content, index) => ({
          sessionId: primarySessionId,
          actorRole: "primary",
          origin: "human",
          content,
          hash: String(index + 1).repeat(64),
          at: new Date(frameStart.getTime() + (index + 1) * 1000),
        })),
        {
          sessionId: workerSessionId,
          actorRole: "worker",
          origin: "parent_agent",
          content: promptContents[0],
          hash: "1".repeat(64),
          at: new Date(frameStart.getTime() + 4500),
        },
      ];
      for (const [index, event] of promptEvents.entries()) {
        const [record] = await sql.unsafe(
          `insert into telemetry.native_records (
             workspace_id, batch_id, record_index, source_start_offset,
             source_end_offset, record_sha256, parse_status,
             native_type, native_payload_type
           ) values ($1, $2, $3, $4, $5, $6, 'ok', 'event_msg', 'user_message')
           returning id`,
          [
            workspaceId, batchId, index, index * 100, index * 100 + 100,
            String(index + 5).repeat(64),
          ],
        );
        await sql.unsafe(
          `insert into telemetry.events (
             workspace_id, session_id, source_record_id, normalizer_version,
             projection_index, source_priority, event_kind, event_subtype,
             actor_role, occurred_at, observed_at, server_received_at,
             message_role, message_origin, content_sha256, content_byte_size,
             content_excerpt
           ) values (
             $1, $2, $3, $4, 0, 100, 'message', 'user_message', $5,
             $6, $6, $6, 'user', $7, $8, $9, $10
           )`,
          [
            workspaceId, event.sessionId, record.id, NORMALIZER_VERSION,
            event.actorRole, event.at.toISOString(), event.origin, event.hash,
            Buffer.byteLength(event.content, "utf8"), event.content,
          ],
        );
      }

      source = new DirectFlameSource({
        databaseUrl: DATABASE_URL,
        workspaceId,
        expectedEmailDomain: "e3group.ai",
      });
      const day = await source.fetchDay({ now: FIXED_NOW });
      const person = day.people[0];
      expect(person.buckets[bucketIndex(frameStart)][3]).toBe(3);

      const interval = await source.fetchInterval({
        personId,
        start: frameStart.toISOString(),
        snapshot: day.snapshot,
        now: FIXED_NOW,
      });
      expect(interval.prompts).toHaveLength(3);
      expect(interval.prompts.map(({ content }) => content)).toEqual(promptContents);
      expect(new Set(interval.prompts.map(({ id }) => id))).toHaveProperty("size", 3);
      expect(interval.prompts.every(({ sessionId }) => sessionId === primarySessionId)).toBe(true);
    } finally {
      if (source) await source.close();
      try {
        await cleanup(sql, workspaceId);
      } finally {
        await sql.end({ timeout: 5 });
      }
    }
  }, 30_000);

  it("returns the same canonical primary-human prompts counted by the aggregate", async () => {
    const workspaceId = crypto.randomUUID();
    const personId = crypto.randomUUID();
    const sessionId = crypto.randomUUID();
    const batchId = crypto.randomUUID();
    const sql = postgres(DATABASE_URL, { max: 1, prepare: false });
    let source;
    const bucketStart = "2026-08-18T11:00:00.000Z";
    const messages = [
      {
        at: "2026-08-18T11:01:00.000Z",
        kind: "agent_message",
        subtype: "agent_message",
        role: "assistant",
        origin: "system",
        nativePayloadType: "agent_message",
        excerpt: "I will inspect the cache implementation.",
        hash: "d".repeat(64),
      },
      {
        at: "2026-08-18T11:02:00.000Z",
        kind: "message",
        subtype: "user_message",
        role: "user",
        origin: "human",
        nativePayloadType: "user_message",
        excerpt: "Fix the cache race and add a regression test.",
        hash: "e".repeat(64),
      },
      {
        at: "2026-08-18T11:03:00.000Z",
        kind: "message",
        subtype: "user_message",
        role: "user",
        origin: "human",
        nativePayloadType: "user_message",
        excerpt: "Also cover cancellation.",
        hash: "f".repeat(64),
      },
    ];

    try {
      await sql.unsafe(
        `insert into telemetry.workspaces (id, slug, name)
         values ($1, $2, 'MCP prompt fixture')`,
        [workspaceId, `mcp-${workspaceId}`],
      );
      await sql.unsafe(
        `insert into telemetry.people (id, workspace_id, identity_key, display_name, email)
         values ($1, $2, $3, 'Prompt Person', 'prompt@e3group.ai')`,
        [personId, workspaceId, `person-${personId}`],
      );
      await sql.unsafe(
        `insert into telemetry.sessions (
           id, workspace_id, person_id, collector_key, native_session_id,
           actor_role, role_version, started_at
         ) values ($1, $2, $3, 'fixture', $5, 'primary', 'fixture.v1', $4)`,
        [sessionId, workspaceId, personId, bucketStart, sessionId],
      );
      await sql.unsafe(
        `insert into telemetry.ingest_batches (
           id, workspace_id, person_id, collector_key, source_kind,
           source_stream_key, generation_key, generation_seq, start_offset,
           end_offset, source_byte_count, source_sha256, storage_path,
           storage_encoding, stored_byte_count, stored_sha256, record_count,
           contract_version
         ) values (
           $1, $2, $3, 'fixture', 'rollout', $4, 'fixture-generation', 0, 0,
           300, 300, repeat('a', 64), $5, 'identity', 300, repeat('b', 64), 3,
           'fixture.v1'
         )`,
        [batchId, workspaceId, personId, `stream-${batchId}`, `fixture/${batchId}`],
      );

      for (const [index, message] of messages.entries()) {
        const [record] = await sql.unsafe(
          `insert into telemetry.native_records (
             workspace_id, batch_id, record_index, source_start_offset,
             source_end_offset, record_sha256, native_type,
             native_payload_type, occurred_at, parse_status
           ) values ($1, $2, $3, $4, $5, repeat('c', 64), 'event_msg', $6, $7, 'ok')
           returning id`,
          [
            workspaceId,
            batchId,
            index,
            index * 100,
            index * 100 + 100,
            message.nativePayloadType,
            message.at,
          ],
        );
        await sql.unsafe(
          `insert into telemetry.events (
             workspace_id, session_id, source_record_id, normalizer_version,
             projection_index, source_priority, event_kind, event_subtype,
             actor_role, occurred_at, observed_at, server_received_at,
             message_role, message_origin, content_sha256, content_byte_size,
             content_excerpt
           ) values (
             $1, $2, $3, $4, 0, 50, $5, $6, 'primary', $7, $7, $7,
             $8, $9, $10, $11, $12
           )`,
          [
            workspaceId,
            sessionId,
            record.id,
            NORMALIZER_VERSION,
            message.kind,
            message.subtype,
            message.at,
            message.role,
            message.origin,
            message.hash,
            Buffer.byteLength(message.excerpt, "utf8"),
            message.excerpt,
          ],
        );
      }

      source = new DirectFlameSource({
        databaseUrl: DATABASE_URL,
        workspaceId,
        expectedEmailDomain: "e3group.ai",
      });
      const aggregate = await source.fetchDay({ now: FIXED_NOW });
      const bucket = aggregate.people[0].buckets[bucketIndex(new Date(bucketStart))];
      const evidence = await source.fetchPromptEvidence({
        personId,
        start: bucketStart,
        snapshot: aggregate.snapshot,
        now: FIXED_NOW,
      });

      expect(bucket[3]).toBe(2);
      expect(evidence.prompts.map(({ excerpt }) => excerpt)).toEqual([
        "Fix the cache race and add a regression test.",
        "Also cover cancellation.",
      ]);
      expect(evidence.eligiblePromptCount).toBe(2);
    } finally {
      if (source) await source.close();
      try {
        await cleanup(sql, workspaceId);
      } finally {
        await sql.end({ timeout: 5 });
      }
    }
  }, 30_000);

  it.each([
    {
      name: "higher priority crosses the window edge",
      rows: [["10:59:59", 100, 10], ["11:00:01", 110, 30]],
      totals: [0, 30, 30], counts: [0, 1, 1],
    },
    {
      name: "equal priority chooses earliest timestamp despite insertion order",
      rows: [["11:00:01", 100, 30], ["10:59:59", 100, 10]],
      totals: [10, 0, 10], counts: [1, 0, 1],
    },
    {
      name: "equal priority and timestamp choose the lower event id",
      rows: [["11:00:00", 100, 10], ["11:00:00", 100, 30]],
      totals: [0, 10, 10], counts: [0, 1, 1],
    },
    {
      name: "equal priority undated observation loses to dated observation",
      rows: [[null, 100, 30], ["11:00:00", 100, 10]],
      totals: [0, 10, 10], counts: [0, 1, 1],
    },
    {
      name: "higher priority undated winner suppresses dated loser",
      rows: [["11:00:00", 100, 10], [null, 110, 30]],
      totals: [0, 0, 0], counts: [0, 0, 0],
    },
    {
      name: "Codex cumulative baseline excludes a provisional row with an in-window winner",
      cumulative: true,
      rows: [
        ["10:30:00", 100, 100, "baseline"],
        ["10:59:00", 10, 120, "X"],
        ["11:01:00", 100, 150, "X"],
        ["11:10:00", 100, 180, "Y"],
      ],
      totals: [100, 80, 180], counts: [1, 2, 3],
    },
    ...["canonical_scope_key", "logical_event_key"].map((collisionKey) => ({
      name: `baseline preserves null ${collisionKey} separately from a literal event:id key`,
      cumulative: true,
      collisionKey,
      rows: [["10:30:00", 100, 100], ["10:45:00", 100, 150], ["11:10:00", 100, 180, "Y"]],
      totals: [30], counts: [1],
    })),
  ])("selects canonical usage across windows: $name", async (fixture) => {
    const workspaceId = crypto.randomUUID();
    const personId = crypto.randomUUID();
    const sessionId = crypto.randomUUID();
    const batchId = crypto.randomUUID();
    const sql = postgres(DATABASE_URL, { max: 1, prepare: false });
    const start = "2026-08-18T10:00:00.000Z";
    const boundary = "2026-08-18T11:00:00.000Z";
    const end = "2026-08-18T12:00:00.000Z";
    let source;

    try {
      await sql.unsafe(
        `insert into telemetry.workspaces (id, slug, name)
         values ($1, $2, 'Synthetic canonical window fixture')`,
        [workspaceId, `canonical-window-${workspaceId}`],
      );
      await sql.unsafe(
        `insert into telemetry.people (id, workspace_id, identity_key, display_name, email)
         values ($1, $2, $3, 'Synthetic User', 'synthetic@e3group.ai')`,
        [personId, workspaceId, `canonical-person-${personId}`],
      );
      await sql.unsafe(
        `insert into telemetry.sessions (
           id, workspace_id, person_id, collector_key, native_session_id,
           actor_role, role_version, model, started_at
         ) values ($1, $2, $3, 'synthetic-collector', 'synthetic-claude-session',
                   'primary', 'synthetic-role.v1', 'synthetic-claude-model', $4)`,
        [sessionId, workspaceId, personId, start],
      );
      await sql.unsafe(
        `insert into telemetry.ingest_batches (
           id, workspace_id, person_id, collector_key, source_provider,
           source_kind, source_stream_key, generation_key, generation_seq,
           start_offset, end_offset, source_byte_count, source_sha256,
           storage_path, storage_encoding, stored_byte_count, stored_sha256,
           record_count, contract_version, first_occurred_at, last_occurred_at
         ) values (
           $1, $2, $3, 'synthetic-collector', $7, $8,
           'synthetic-stream', 'synthetic-generation', 0, 0, $9::integer, $9::integer,
           repeat('a', 64), $4, 'identity', $9::integer, repeat('b', 64), $9::integer,
           'sherlock.rollout-batch.v1', $5, $6
         )`,
        [batchId, workspaceId, personId, `synthetic/${batchId}.jsonl`, start, end,
          fixture.cumulative ? "codex" : "claude_code",
          fixture.cumulative ? "rollout" : "transcript", fixture.rows.length],
      );
      let firstEventId;
      for (const [index, [time, priority, total, logical = "message"]] of fixture.rows.entries()) {
        const at = time === null ? null : `2026-08-18T${time}.000Z`;
        const [record] = await sql.unsafe(
          `insert into telemetry.native_records (
             workspace_id, batch_id, record_index, source_start_offset,
             source_end_offset, record_sha256, native_type, occurred_at, parse_status
           ) values ($1, $2, $3::integer, $3::bigint, $3::bigint + 1,
                     repeat('c', 64), 'assistant', $4, 'ok')
           returning id`,
          [workspaceId, batchId, index, at],
        );
        const collisionValue = index === 0 ? null : `event:${firstEventId}`;
        const scopeKey = fixture.collisionKey === "canonical_scope_key" && index < 2
          ? collisionValue : "session:synthetic-claude-session";
        const logicalKey = fixture.collisionKey && index < 2
          ? collisionValue : logical;
        const [event] = await sql.unsafe(
          `insert into telemetry.events (
             workspace_id, session_id, source_record_id, normalizer_version,
             projection_index, canonical_scope_key, logical_event_key,
             source_priority, event_kind, actor_role, occurred_at, observed_at,
             server_received_at, model, usage_stream_key, usage_scope,
             usage_is_cumulative, input_tokens, cached_input_tokens,
             output_tokens, reasoning_tokens, total_tokens
           ) values (
             $1, $2, $3, $4, 0, $11,
             $8, $5, 'usage', 'primary', $6, $6, $10,
             'synthetic-claude-model', 'session:synthetic-claude-session:message:synthetic-message',
             'message', $9, $7, 0, 0, 0, $7
           ) returning id`,
          [workspaceId, sessionId, record.id,
            fixture.cumulative ? NORMALIZER_VERSION : CLAUDE_NORMALIZER_VERSION,
            priority, at, total, logicalKey, fixture.cumulative ?? false, end, scopeKey],
        );
        firstEventId ??= event.id;
      }
      source = new DirectFlameSource({
        databaseUrl: DATABASE_URL, workspaceId, expectedEmailDomain: "e3group.ai",
      });
      const querySource = createSherlockQuerySource(source);
      const windows = [];
      const coverageEvents = [];
      const ranges = fixture.collisionKey
        ? [[boundary, end]] : [[start, boundary], [boundary, end], [start, end]];
      for (const [from, to] of ranges) {
        await expectUsageQueryParity(sql, workspaceId, { start: from, end: to });
        windows.push(await querySource.fetchUsage({ start: from, end: to, now: new Date(end) }));
        coverageEvents.push((await querySource.fetchCoverage({
          start: from, end: to, now: new Date(end),
        })).observedUsageEvents);
      }
      const totals = windows.map((result) => result.groups.reduce(
        (sum, group) => sum + group.tokens.total, 0,
      ));

      expect(totals).toEqual(fixture.totals);
      if (!fixture.collisionKey) expect(totals[0] + totals[1]).toBe(totals[2]);
      expect(windows.map((result) => result.coverage.observedUsageEvents)).toEqual(fixture.counts);
      expect(coverageEvents).toEqual(fixture.counts);
      const [{ count }] = await sql.unsafe(
        "select count(*)::int count from telemetry.events where workspace_id = $1",
        [workspaceId],
      );
      expect(count).toBe(fixture.rows.length);
    } finally {
      if (source) await source.close();
      try {
        await cleanup(sql, workspaceId);
      } finally {
        await sql.end({ timeout: 5 });
      }
    }
  }, 30_000);

  it("pages old session metadata at a fixed read time with tied creation timestamps", async () => {
    const workspaceId = crypto.randomUUID();
    const personId = crypto.randomUUID();
    const sessionIds = Array.from({ length: 3 }, () => crypto.randomUUID()).sort().reverse();
    const sql = postgres(DATABASE_URL, { max: 1, prepare: false });
    const now = new Date("2026-09-01T12:00:00.000Z");
    const old = "2026-07-01T00:00:00.000Z";
    let source;

    try {
      await sql.unsafe(
        `insert into telemetry.workspaces (id, slug, name)
         values ($1, $2, 'Synthetic historical pagination fixture')`,
        [workspaceId, `old-pagination-${workspaceId}`],
      );
      await sql.unsafe(
        `insert into telemetry.people (id, workspace_id, identity_key, display_name, email)
         values ($1, $2, $3, 'Synthetic User', 'synthetic@e3group.ai')`,
        [personId, workspaceId, `pagination-person-${personId}`],
      );
      const insertSession = async (id, createdAt) => await sql.unsafe(
        `insert into telemetry.sessions (
           id, workspace_id, person_id, collector_key, native_session_id,
           actor_role, role_version, started_at, created_at
         ) values ($1::uuid, $2, $3, 'synthetic-collector', $1::text,
                   'primary', 'synthetic-role.v1', $4, $5)`,
        [id, workspaceId, personId, old, createdAt],
      );
      for (const id of sessionIds) await insertSession(id, old);
      source = new DirectFlameSource({
        databaseUrl: DATABASE_URL, workspaceId, expectedEmailDomain: "e3group.ai",
      });
      const querySource = createSherlockQuerySource(source);
      const first = await querySource.fetchSessions({ limit: 1, now });
      const lateSessionId = crypto.randomUUID();
      await insertSession(lateSessionId, "2026-09-01T12:00:01.000Z");
      const second = await querySource.fetchSessions({
        limit: 1, cursor: first.nextCursor, now: new Date("2026-09-01T12:00:02.000Z"),
      });
      const third = await querySource.fetchSessions({
        limit: 1, cursor: second.nextCursor, now: new Date("2026-09-01T12:00:03.000Z"),
      });

      expect([first, second, third].flatMap((page) => page.sessions.map(
        (session) => session.sessionId,
      ))).toEqual(sessionIds);
      expect(first.nextCursor).not.toBeNull();
      expect(second.nextCursor).not.toBeNull();
      expect(third.nextCursor).toBeNull();
      expect(second.window).toEqual(first.window);
      expect(third.window).toEqual(first.window);
      expect(first.sessions[0].startedAt).toBe(old);
    } finally {
      if (source) await source.close();
      try {
        await cleanup(sql, workspaceId);
      } finally {
        await sql.end({ timeout: 5 });
      }
    }
  }, 30_000);

  it("queries canonical usage with projector parity and a canonical baseline", async () => {
    const workspaceId = crypto.randomUUID();
    const personId = crypto.randomUUID();
    const sessionId = crypto.randomUUID();
    const batchId = crypto.randomUUID();
    const sql = postgres(DATABASE_URL, { max: 1, prepare: false });
    const start = new Date("2026-08-18T11:00:00.000Z");
    const end = new Date("2026-08-18T12:00:00.000Z");
    let source;

    try {
      await sql.unsafe(
        `insert into telemetry.workspaces (id, slug, name)
         values ($1, $2, 'MCP usage fixture')`,
        [workspaceId, `mcp-usage-${workspaceId}`],
      );
      await sql.unsafe(
        `insert into telemetry.people (
           id, workspace_id, identity_key, display_name, email
         ) values ($1, $2, $3, 'Usage User', 'usage@e3group.ai')`,
        [personId, workspaceId, `mcp-usage-person-${personId}`],
      );
      await sql.unsafe(
        `insert into telemetry.sessions (
           id, workspace_id, person_id, collector_key, native_session_id,
           actor_role, role_version, model, started_at, created_at
         ) values ($1, $2, $3, 'mcp-usage-collector', 'mcp-usage-session',
                   'primary', 'mcp-usage-role.v1', 'gpt-5.6-sol', $4, $4)`,
        [sessionId, workspaceId, personId, "2026-08-18T10:00:00.000Z"],
      );
      await sql.unsafe(
        `insert into telemetry.ingest_batches (
           id, workspace_id, person_id, collector_key, source_provider,
           source_kind, source_stream_key, generation_key, generation_seq,
           start_offset, end_offset, source_byte_count, source_sha256,
           storage_path, storage_encoding, stored_byte_count, stored_sha256,
           record_count, contract_version, first_occurred_at, last_occurred_at
         ) values (
           $1, $2, $3, 'mcp-usage-collector', 'codex', 'rollout',
           'mcp-usage-stream', 'mcp-usage-generation', 0, 0, 8, 8,
           repeat('a', 64), $4, 'identity', 8, repeat('b', 64), 8,
           'sherlock.rollout-batch.v1', $5, $6
         )`,
        [
          batchId,
          workspaceId,
          personId,
          `mcp-usage-tests/${batchId}.jsonl`,
          "2026-08-18T10:40:00.000Z",
          "2026-08-18T11:50:00.000Z",
        ],
      );
      const records = await sql.unsafe(
        `insert into telemetry.native_records (
           workspace_id, batch_id, record_index, source_start_offset,
           source_end_offset, record_sha256, native_type,
           native_payload_type, occurred_at, parse_status
         )
         select $1, $2, index, index, index + 1,
                lpad(to_hex(index + 1), 64, '0'), 'event_msg', 'token_count',
                $3::timestamptz + index * interval '10 minutes', 'ok'
           from generate_series(0, 7) index
          order by index
         returning id, record_index`,
        [workspaceId, batchId, "2026-08-18T10:40:00.000Z"],
      );
      const recordId = (index) =>
        records.find((record) => record.record_index === index).id;
      const insertUsage = async ({
        record, version = LEGACY_CODEX_NORMALIZER_VERSION, projection = 0,
        priority = 100, at, scope, logical, stream, cumulative, total,
        output = 0, model = "gpt-5.6-sol",
      }) => await sql.unsafe(
        `insert into telemetry.events (
           workspace_id, session_id, source_record_id, normalizer_version,
           projection_index, canonical_scope_key, logical_event_key,
           source_priority, event_kind, actor_role, occurred_at, observed_at,
           server_received_at, model, usage_stream_key, usage_scope,
           usage_is_cumulative, input_tokens, cached_input_tokens,
           output_tokens, reasoning_tokens, total_tokens
         ) values (
           $1, $2, $3, $4, $5, $6, $7, $8, 'usage', 'primary', $9, $9, $9,
           $14, $10, 'session', $11, $12, 0, $13, 0, $12
         )`,
        [
          workspaceId, sessionId, recordId(record), version, projection,
          scope, logical, priority, at, stream, cumulative, total, output, model,
        ],
      );

      // The later raw baseline duplicate loses to the higher-priority row.
      await insertUsage({
        record: 0, at: "2026-08-18T10:40:00.000Z", scope: "baseline",
        logical: "baseline", stream: "main", cumulative: true, total: 100,
      });
      await insertUsage({
        record: 0, projection: 1, priority: 10,
        at: "2026-08-18T10:50:00.000Z", scope: "baseline",
        logical: "baseline", stream: "main", cumulative: true, total: 130,
      });
      await insertUsage({
        record: 1, priority: 10, at: "2026-08-18T11:10:00.000Z",
        scope: "inside-one", logical: "inside-one", stream: "main",
        cumulative: true, total: 140,
      });
      await insertUsage({
        record: 1, projection: 1, priority: 100,
        at: "2026-08-18T11:10:00.000Z", scope: "inside-one",
        logical: "inside-one", stream: "main", cumulative: true, total: 150,
      });
      await insertUsage({
        record: 2, at: "2026-08-18T11:20:00.000Z", scope: "inside-two",
        logical: "inside-two", stream: "main", cumulative: true, total: 170,
      });

      // Pre-cutover v2 is active only when this source record has no v1 row.
      await insertUsage({
        record: 3, version: NORMALIZER_VERSION,
        at: "2026-08-18T11:30:00.000Z", scope: "fallback",
        logical: "fallback", stream: "main", cumulative: true, total: 180,
      });
      await insertUsage({
        record: 4, at: "2026-08-18T11:35:00.000Z", scope: "paired",
        logical: "paired", stream: "paired", cumulative: false, total: 7,
        output: null,
      });
      await insertUsage({
        record: 4, version: NORMALIZER_VERSION,
        at: "2026-08-18T11:35:00.000Z", scope: "paired-v2",
        logical: "paired-v2", stream: "paired-v2", cumulative: false,
        total: 999,
      });

      // This separate stream has no baseline before the window, then regresses;
      // neither its first snapshot nor the ambiguous recovery can be counted.
      for (const [record, total] of [[5, 100], [6, 90], [7, 110]]) {
        await insertUsage({
          record, at: `2026-08-18T11:${40 + (record - 5) * 5}:00.000Z`,
          scope: `regression-${record}`, logical: `regression-${record}`,
          stream: "regression", cumulative: true, total,
          model: record === 5 ? "gpt-5.6-sol" : "model-B",
        });
      }

      source = new DirectFlameSource({
        databaseUrl: DATABASE_URL,
        workspaceId,
        expectedEmailDomain: "e3group.ai",
      });
      const querySource = createSherlockQuerySource(source);
      const usage = await querySource.fetchUsage({
        start: start.toISOString(),
        end: end.toISOString(),
        now: end,
      });
      const coverage = await querySource.fetchCoverage({
        start: start.toISOString(),
        end: end.toISOString(),
        now: end,
      });
      const sessions = await querySource.fetchSessions({
        start: "2026-08-18T09:00:00.000Z",
        end: end.toISOString(),
        now: end,
      });
      const session = await querySource.fetchSession({ sessionId });

      // This fixture has no native turn_context; neither event nor session model
      // hints are valid historical attribution evidence.
      expect(usage.groups).toHaveLength(1);
      expect(usage.groups[0]).toMatchObject({
        personId,
        provider: "codex",
        model: "unknown",
        tokens: { input: null, cachedInput: null, output: null, reasoning: null, total: null },
        knownTokens: { input: 87, cachedInput: 0, output: 0, reasoning: 0, total: 87 },
        usageEventCount: 7,
        coverage: { excludedUsageEvents: 4, missingCumulativeBaselines: 1, regressedCumulativeStreams: 1, missingModelObservations: 7 },
      });
      expect(usage.coverage).toMatchObject({
        state: "partial",
        observedUsageEvents: 7,
        streams: 3,
        regressedCumulativeStreams: 1,
        missingTokenComponents: ["output"],
      });
      expect(coverage).toMatchObject({
        state: "partial",
        observedSessions: 1,
        observedUsageEvents: 7,
      });
      expect(sessions.sessions.map(({ sessionId: id }) => id)).toEqual([sessionId]);
      expect(session).toMatchObject({
        session: { sessionId, provider: "codex", model: "gpt-5.6-sol" },
        observedEventCounts: { messages: 0, toolCalls: 0, usage: 8 },
      });
    } finally {
      if (source) await source.close();
      try {
        await cleanup(sql, workspaceId);
      } finally {
        await sql.end({ timeout: 5 });
      }
    }
  }, 30_000);
});

// Rolled-back synthetic evidence exercises real RLS and MVCC without changing
// telemetry or leaving mutable cleanup exceptions for append-only annotations.
describePostgres("Bonaparte automated run annotations", () => {
  it("bounds classification, preserves old snapshots, and reverses by appending", async () => {
    const sql = postgres(DATABASE_URL, { max: 1, prepare: false });
    const workspace = crypto.randomUUID();
    const person = crypto.randomUUID();
    const session = crypto.randomUUID();
    const other = crypto.randomUUID();
    const rollback = new Error("synthetic annotation rollback");
    try {
      const [{ snapshot }] = await sql.unsafe("select pg_current_snapshot()::text snapshot");
      await expect(sql.begin(async (tx) => {
        await tx.unsafe("insert into telemetry.workspaces (id, slug, name) values ($1, $2, 'Synthetic automation')", [workspace, workspace]);
        await tx.unsafe("insert into telemetry.people (id, workspace_id, identity_key, email) values ($1::uuid, $2::uuid, $1::uuid::text, 'synthetic@e3group.ai')", [person, workspace]);
        for (const id of [session, other]) await tx.unsafe(`insert into telemetry.sessions
          (id, workspace_id, person_id, collector_key, native_session_id, actor_role, role_version, started_at)
          values ($1::uuid, $2::uuid, $3::uuid, 'synthetic', $1::uuid::text, 'primary', 'synthetic.v1', '2026-10-05T13:00:00Z')`, [id, workspace, person]);
        const append = (classification, evidence) => tx.unsafe(`insert into analytics.bonaparte_run_classifications
          (workspace_id, session_id, effective_start, effective_end, classification, reason, evidence_sha256, request_reference)
          values ($1, $2, '2026-10-05T13:00:00Z', '2026-10-05T14:00:00Z', $3, 'Synthetic supervisor provenance', $4, 'integration test')`, [workspace, session, classification, evidence.repeat(64)]);
        await append("automated_run", "a");
        const check = async (id, at, visible = null) => (await tx.unsafe("select analytics.bonaparte_is_automated_run($1, $2, $3, $4::pg_snapshot) automated", [workspace, id, at, visible]))[0].automated;
        expect(await check(session, "2026-10-05T13:00:00Z")).toBe(true);
        expect(await check(session, "2026-10-05T12:59:59Z")).toBe(false);
        expect(await check(session, "2026-10-05T14:00:00Z")).toBe(false);
        expect(await check(other, "2026-10-05T13:30:00Z")).toBe(false);
        expect(await check(session, "2026-10-05T13:30:00Z", snapshot)).toBe(false);
        // A post-commit-style snapshot sees this transaction ID; the old one does not.
        const [{ visible }] = await tx.unsafe("select ((xmin::text::bigint + 1)::text || ':' || (xmin::text::bigint + 1)::text || ':')::pg_snapshot::text visible from analytics.bonaparte_run_classifications where workspace_id = $1 limit 1", [workspace]);
        // Reader visibility of origin annotations must follow the source session.
        await tx.unsafe(`insert into analytics.bonaparte_run_classifications
          (workspace_id, session_id, effective_start, effective_end, classification, reason, evidence_sha256, request_reference)
          values ($1, $2, '2026-10-05T13:00:00Z', '2026-10-05T14:00:00Z', 'automated_run', 'Synthetic private run', $3, 'integration test')`, [workspace, other, "c".repeat(64)]);
        await tx.unsafe("alter table telemetry.sessions enable row level security");
        await tx.unsafe("create policy synthetic_annotation_visibility on telemetry.sessions for select to sherlock_reader using (true)");
        await tx.unsafe(`create policy synthetic_annotation_private_session on telemetry.sessions as restrictive for select to sherlock_reader using (id <> '${other}'::uuid)`);
        await tx.unsafe("set local role sherlock_reader");
        expect(await check(other, "2026-10-05T13:30:00Z")).toBe(false);
        expect((await tx.unsafe("select count(*)::int n from analytics.bonaparte_run_classifications where workspace_id = $1 and session_id = $2", [workspace, other]))[0].n).toBe(0);
        expect(await check(session, "2026-10-05T13:30:00Z", visible)).toBe(true);
        await tx.unsafe("reset role");
        await expect(tx.savepoint((sp) => sp.unsafe("update analytics.bonaparte_run_classifications set reason = 'changed' where workspace_id = $1", [workspace]))).rejects.toThrow("append-only");
        await expect(tx.savepoint((sp) => sp.unsafe("delete from analytics.bonaparte_run_classifications where workspace_id = $1", [workspace]))).rejects.toThrow("append-only");
        await append("default", "b");
        expect(await check(session, "2026-10-05T13:30:00Z")).toBe(false);
        expect((await tx.unsafe("select count(*)::int n from analytics.bonaparte_run_classifications where workspace_id = $1 and session_id = $2", [workspace, session]))[0].n).toBe(2);
        throw rollback;
      })).rejects.toBe(rollback);
    } finally {
      await sql.end({ timeout: 5 });
    }
  });
});
