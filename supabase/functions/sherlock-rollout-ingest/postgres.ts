// postgres.js 3.4.9 plus the upstream nextWrite fix: a query issued on a
// transaction whose socket just closed (the rollback after a dropped
// connection) otherwise throws from a timer and kills the edge worker, which
// no global error listener prevents in the Supabase edge runtime. Same pin as
// workers/telemetry-processor. https://github.com/porsager/postgres/pull/1168
import "./node_globals.ts";
// @deno-types="npm:postgres@3.4.9"
import postgres from "postgres-fixed";
import { type CollectorGrant, collectorKeyForIdentity } from "./attribution.ts";
import {
  type Attribution,
  type BatchManifest,
  type CollectorIdentity,
  type CommittedReceipt,
  IngestError,
  receiptFromRow,
  storagePath,
  timestampMicros,
} from "./contract.ts";
import type { ExclusionsReceipt, ExclusionsRepository } from "./exclusions.ts";
import type { BatchRepository, WorkloadClassHint } from "./service.ts";

type Sql = ReturnType<typeof postgres>;
type Queryable = Pick<Sql, "unsafe">;

export const EDGE_FUNCTION_DATABASE_POOL_MAX = 1;
// Supavisor sometimes stalls a new client in SCRAM auth for more than 5 s.
// Eight seconds outwaits short stalls and still leaves the request time for
// one fresh connection before the collector's 20 s HTTP timeout.
export const EDGE_FUNCTION_DATABASE_CONNECT_TIMEOUT_SECONDS = 8;

// Connection-level failures from postgres.js, the Deno socket layer, Postgres
// and Supavisor. None of them means the batch was rejected, and every ingest
// write is idempotent, so the caller may retry the whole request.
const CONNECTION_ERROR_CODES = new Set([
  "CONNECT_TIMEOUT",
  "CONNECTION_CLOSED",
  "CONNECTION_DESTROYED",
  "CONNECTION_ENDED",
  "EBADF",
  "ECONNABORTED",
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTCONN",
  "EPIPE",
  "ETIMEDOUT",
  "EAI_AGAIN",
  "53300", // too_many_connections
  "57P01", // admin_shutdown
  "57P02", // crash_shutdown
  "57P03", // cannot_connect_now
]);
const SUPAVISOR_TRANSIENT =
  /^\((EDBHANDLEREXITED|ECHECKOUTTIMEOUT)\)|Max client connections reached/;
// npm builds (".../postgres/3.4.7/src/") and the pinned fork (".../postgres/<sha>/src/").
const POSTGRES_JS_CONNECTION_FRAME =
  /\/postgres\/[0-9a-f.]+\/src\/connection\.js/;

export function isDatabaseConnectionError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const { code, message, stack } = error as {
    code?: unknown;
    message?: unknown;
    stack?: unknown;
  };
  if (typeof code === "string") {
    if (CONNECTION_ERROR_CODES.has(code) || code.startsWith("08")) {
      return true;
    }
    // Supavisor reports pool faults as XX000 with a tag. Configuration
    // errors (unknown tenant, bad password) are not retried.
    if (
      code === "XX000" && typeof message === "string" &&
      SUPAVISOR_TRANSIENT.test(message)
    ) {
      return true;
    }
  }
  // A postgres.js write on a socket that already closed (nextWrite on null).
  return error instanceof TypeError && typeof stack === "string" &&
    typeof message === "string" && message.includes("(reading 'write')") &&
    POSTGRES_JS_CONNECTION_FRAME.test(stack);
}

export function edgeFunctionDatabaseUrl(databaseUrl: string): string {
  let url: URL;
  try {
    url = new URL(databaseUrl);
    if (
      !["postgres:", "postgresql:"].includes(url.protocol) || !url.hostname
    ) {
      throw new Error("invalid Postgres URL");
    }
  } catch {
    throw new IngestError(
      "invalid_configuration",
      "SHERLOCK_INGEST_DATABASE_URL must be a valid Postgres URL",
      500,
    );
  }
  const hostname = url.hostname.toLowerCase();
  const isSupabasePooler = hostname === "pooler.supabase.com" ||
    hostname.endsWith(".pooler.supabase.com");
  if (isSupabasePooler && (url.port === "" || url.port === "5432")) {
    url.port = "6543";
  }
  if (hostname.startsWith("db.") && hostname.endsWith(".supabase.co")) {
    throw new IngestError(
      "invalid_configuration",
      "SHERLOCK_INGEST_DATABASE_URL must use the Supabase transaction pooler (port 6543)",
      500,
    );
  }
  return url.toString();
}

export interface DatabaseClientOptions {
  connectTimeoutSeconds?: number;
  maxConnections?: number;
}

export function edgeFunctionDatabaseClient(
  databaseUrl: string,
  {
    connectTimeoutSeconds = EDGE_FUNCTION_DATABASE_CONNECT_TIMEOUT_SECONDS,
    maxConnections = EDGE_FUNCTION_DATABASE_POOL_MAX,
  }: DatabaseClientOptions = {},
): Sql {
  return postgres(edgeFunctionDatabaseUrl(databaseUrl), {
    prepare: false,
    max: maxConnections,
    idle_timeout: 5,
    connect_timeout: connectTimeoutSeconds,
    // The array-type lookup postgres.js runs on each new connection is
    // not awaited, so a connection lost during it escapes as an
    // unhandled rejection and kills the worker. Ingest uses no arrays.
    fetch_types: false,
  });
}

export function advisoryLockIdentity(
  attribution: Attribution,
  manifest: BatchManifest,
): string {
  return JSON.stringify([
    attribution.workspace_id,
    attribution.collector_key,
    manifest.source_kind,
    manifest.source_stream_key,
  ]);
}

const RECEIPT_COLUMNS = `
  id, workspace_id, person_id, collector_key, source_kind, source_stream_key,
  generation_key, generation_seq, start_offset, end_offset, source_byte_count,
  source_sha256, storage_path, stored_byte_count, stored_sha256, record_count,
  contract_version, committed_at
`;

function assertExact(
  row: Record<string, unknown>,
  attribution: Attribution,
  manifest: BatchManifest,
): void {
  const expected: Record<string, unknown> = {
    source_provider: manifest.source_provider,
    source_sha256: manifest.source_sha256,
    source_byte_count: manifest.source_byte_count,
    storage_encoding: manifest.storage_encoding,
    stored_byte_count: manifest.stored_byte_count,
    stored_sha256: manifest.stored_sha256,
    record_count: manifest.record_count,
    contract_version: manifest.contract_version,
    observed_native_session_id: manifest.observed_native_session_id,
    observed_parent_native_session_id:
      manifest.observed_parent_native_session_id,
    first_occurred_at: manifest.first_occurred_at,
    last_occurred_at: manifest.last_occurred_at,
    codex_version: manifest.codex_version,
    source_version: manifest.source_version,
    collector_version: manifest.collector_version,
    storage_path: storagePath(attribution, manifest),
  };
  for (const [field, value] of Object.entries(expected)) {
    const actual = typeof value === "number" ? Number(row[field]) : row[field];
    const timestampField = field === "first_occurred_at" ||
      field === "last_occurred_at";
    const equal = timestampField && value !== null
      ? timestampMicros(String(actual)) === timestampMicros(String(value))
      : actual === value;
    if (!equal) {
      throw new IngestError(
        "range_identity_conflict",
        `the committed byte range has a conflicting ${field}`,
        409,
      );
    }
  }
}

export function assertExactRecords(
  rows: readonly Record<string, unknown>[],
  manifest: BatchManifest,
): void {
  if (rows.length !== manifest.records.length) {
    throw new IngestError(
      "record_identity_conflict",
      "committed native record count differs from the retry manifest",
      409,
    );
  }
  rows.forEach((row, index) => {
    const record = manifest.records[index];
    const expected: Record<string, unknown> = {
      record_index: record.record_index,
      source_start_offset: record.source_start_offset,
      source_end_offset: record.source_end_offset,
      record_sha256: record.record_sha256,
      native_type: record.native_type,
      native_payload_type: record.native_payload_type,
      parse_status: record.parse_status,
      native_record_start_offset: record.native_record_start_offset ?? null,
      native_record_end_offset: record.native_record_end_offset ?? null,
      native_record_sha256: record.native_record_sha256 ?? null,
      fragment_index: record.fragment_index ?? null,
      fragment_count: record.fragment_count ?? null,
    };
    for (const [field, value] of Object.entries(expected)) {
      const rowValue = row[field] ?? null;
      const actual = typeof value === "number" ? Number(rowValue) : rowValue;
      if (actual !== value) {
        throw new IngestError(
          "record_identity_conflict",
          `committed native record ${index} differs in ${field}`,
          409,
        );
      }
    }
    const actualOccurredAt = row.occurred_at;
    const occurredAtMatches = record.occurred_at === null
      ? actualOccurredAt === null
      : timestampMicros(String(actualOccurredAt)) ===
        timestampMicros(record.occurred_at);
    if (!occurredAtMatches) {
      throw new IngestError(
        "record_identity_conflict",
        `committed native record ${index} differs in occurred_at`,
        409,
      );
    }
  });
}

async function assertCommittedRecords(
  sql: Queryable,
  workspaceId: string,
  batchId: unknown,
  manifest: BatchManifest,
): Promise<void> {
  const rows = await sql.unsafe(
    `select record_index, source_start_offset, source_end_offset, record_sha256,
            native_type, native_payload_type,
            to_char(occurred_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as occurred_at,
            parse_status, native_record_start_offset, native_record_end_offset,
            native_record_sha256, fragment_index, fragment_count
       from telemetry.native_records
      where workspace_id = $1 and batch_id = $2
      order by record_index`,
    [workspaceId, String(batchId)],
  );
  assertExactRecords(rows as Record<string, unknown>[], manifest);
}

async function findExactBatch(
  sql: Queryable,
  attribution: Attribution,
  manifest: BatchManifest,
): Promise<Record<string, unknown> | null> {
  const rows = await sql.unsafe(
    `select ${RECEIPT_COLUMNS}, source_provider, storage_encoding,
            observed_native_session_id, observed_parent_native_session_id,
            to_char(first_occurred_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as first_occurred_at,
            to_char(last_occurred_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as last_occurred_at,
            codex_version, source_version, collector_version
       from telemetry.ingest_batches
      where workspace_id = $1 and collector_key = $2 and source_kind = $3
        and source_stream_key = $4 and generation_seq = $5
        and generation_key = $6 and start_offset = $7 and end_offset = $8`,
    [
      attribution.workspace_id,
      attribution.collector_key,
      manifest.source_kind,
      manifest.source_stream_key,
      manifest.generation_seq,
      manifest.generation_key,
      manifest.start_offset,
      manifest.end_offset,
    ],
  );
  if (rows.length === 0) return null;
  const row = rows[0] as Record<string, unknown>;
  assertExact(row, attribution, manifest);
  await assertCommittedRecords(sql, attribution.workspace_id, row.id, manifest);
  return row;
}

// A batch whose range clashes with a committed one in its stream is refused.
// Committed batches are never deleted, so a clash seen without the stream
// lock still holds when the commit takes it.
async function assertNoRangeConflict(
  sql: Queryable,
  attribution: Attribution,
  manifest: BatchManifest,
): Promise<void> {
  const mappingConflict = await sql.unsafe(
    `select 1
       from telemetry.ingest_batches
      where workspace_id = $1 and collector_key = $2 and source_kind = $3
        and source_stream_key = $4
        and ((generation_seq = $5 and generation_key <> $6)
          or (generation_key = $6 and generation_seq <> $5))
      limit 1`,
    [
      attribution.workspace_id,
      attribution.collector_key,
      manifest.source_kind,
      manifest.source_stream_key,
      manifest.generation_seq,
      manifest.generation_key,
    ],
  );
  if (mappingConflict.length > 0) {
    throw new IngestError(
      "generation_mapping_conflict",
      "generation sequence and opaque key mapping is inconsistent",
      409,
    );
  }

  const overlap = await sql.unsafe(
    `select 1
       from telemetry.ingest_batches
      where workspace_id = $1 and collector_key = $2 and source_kind = $3
        and source_stream_key = $4 and generation_seq = $5
        and int8range(start_offset, end_offset, '[)') && int8range($6, $7, '[)')
      limit 1`,
    [
      attribution.workspace_id,
      attribution.collector_key,
      manifest.source_kind,
      manifest.source_stream_key,
      manifest.generation_seq,
      manifest.start_offset,
      manifest.end_offset,
    ],
  );
  if (overlap.length > 0) {
    throw new IngestError(
      "range_overlap",
      "batch byte range overlaps a committed range in this generation",
      409,
    );
  }
}

// The exact batch's committed row, or null when the batch is new. A batch the
// commit would refuse is refused here, before its upload (about 40% of
// requests on Nov 4 were 409s).
export async function findExactBeforeUpload(
  sql: Queryable,
  attribution: Attribution,
  manifest: BatchManifest,
  firstLookup: typeof findExactBatch = findExactBatch,
): Promise<Record<string, unknown> | null> {
  const row = await firstLookup(sql, attribution, manifest);
  if (row) return row;
  try {
    await assertNoRangeConflict(sql, attribution, manifest);
  } catch (error) {
    if (!(error instanceof IngestError) || error.status !== 409) throw error;
    // The exact batch may have committed between the two reads; its replay
    // gets the receipt, as the commit would answer.
    const committed = await findExactBatch(sql, attribution, manifest);
    if (committed) return committed;
    throw error;
  }
  return null;
}

export class PostgresBatchRepository
  implements BatchRepository, ExclusionsRepository {
  constructor(private readonly sql: Sql) {}

  static connect(
    databaseUrl: string,
    options: DatabaseClientOptions = {},
  ): PostgresBatchRepository {
    return new PostgresBatchRepository(
      edgeFunctionDatabaseClient(databaseUrl, options),
    );
  }

  async close(): Promise<void> {
    await this.sql.end();
  }

  // Drops a broken client at once: pending queries reject, nothing waits.
  abandon(): void {
    this.sql.end({ timeout: 0 }).catch(() => undefined);
  }

  // Stops a client that is not known to be broken: queries already running
  // on it get a few seconds to finish, then it is destroyed regardless. A
  // graceful end() is not enough: once the running transaction commits it
  // resolves, and postgres.js then reconnects for a queued query, forever if
  // the pooler keeps closing cleanly.
  retire(graceMs = 5_000): void {
    setTimeout(() => this.abandon(), graceMs);
  }

  // Additive and scoped to the caller's own person; the definer function
  // validates every id again. Absent in environments without the optional
  // sherlock_access schema, which reports as temporarily unavailable.
  async recordOwnerExclusions(
    attribution: { workspace_id: string; person_id: string },
    nativeSessionIds: readonly string[],
  ): Promise<ExclusionsReceipt> {
    let rows: readonly Record<string, unknown>[];
    try {
      rows = await this.sql.begin(async (tx) => {
        await tx.unsafe("set local role sherlock_ingest");
        return await tx.unsafe(
          `select accepted, total
             from sherlock_access.record_owner_session_exclusions(
               $1::uuid, $2::uuid, $3::text[])`,
          [
            attribution.workspace_id,
            attribution.person_id,
            `{${nativeSessionIds.join(",")}}`,
          ],
        );
      });
    } catch (error) {
      throw exclusionsError(error);
    }
    if (rows.length !== 1) {
      throw new IngestError(
        "exclusions_unavailable",
        "owner exclusions could not be recorded",
        503,
      );
    }
    return {
      accepted: Number(rows[0].accepted),
      total: Number(rows[0].total),
    };
  }

  async resolveAttribution(
    grant: CollectorGrant,
    identity: CollectorIdentity,
  ): Promise<Attribution> {
    const collectorKey = await collectorKeyForIdentity(grant, identity);
    const personId = await this.sql.begin(async (tx) => {
      await tx.unsafe("set local role sherlock_ingest");
      await tx.unsafe(
        "select pg_advisory_xact_lock(hashtextextended($1, 0))",
        [JSON.stringify([grant.workspace_id, identity.email])],
      );
      const existing = await tx.unsafe(
        `select id
           from telemetry.people
          where workspace_id = $1 and email = $2
          order by created_at, id
          limit 2`,
        [grant.workspace_id, identity.email],
      );
      if (existing.length > 1) {
        throw new IngestError(
          "identity_conflict",
          "more than one person has the supplied email",
          409,
        );
      }
      if (existing.length === 1) {
        const id = String(existing[0].id);
        await tx.unsafe(
          `update telemetry.people
              set display_name = $1, github_id = $2, email = $3
            where workspace_id = $4 and id = $5
              and (display_name, github_id, email)
                    is distinct from ($1, $2, $3)`,
          [
            identity.name,
            identity.github_id,
            identity.email,
            grant.workspace_id,
            id,
          ],
        );
        return id;
      }

      const inserted = await tx.unsafe(
        `insert into telemetry.people (
           id, workspace_id, identity_key, display_name, github_id, email
         ) values ($1, $2, $3, $4, $5, $6)
         on conflict (workspace_id, identity_key) do update set
           display_name = excluded.display_name,
           github_id = excluded.github_id,
           email = excluded.email
         where (telemetry.people.display_name, telemetry.people.github_id,
                telemetry.people.email)
               is distinct from
               (excluded.display_name, excluded.github_id, excluded.email)
         returning id`,
        [
          crypto.randomUUID(),
          grant.workspace_id,
          `email:${identity.email}`,
          identity.name,
          identity.github_id,
          identity.email,
        ],
      );
      if (inserted.length > 0) return String(inserted[0].id);

      const unchanged = await tx.unsafe(
        `select id
           from telemetry.people
          where workspace_id = $1 and identity_key = $2
          limit 1`,
        [grant.workspace_id, `email:${identity.email}`],
      );
      if (unchanged.length === 0) {
        throw new IngestError(
          "identity_conflict",
          "the person identity changed while resolving attribution",
          409,
        );
      }
      return String(unchanged[0].id);
    });
    return {
      workspace_id: grant.workspace_id,
      person_id: personId,
      collector_key: collectorKey,
    };
  }

  async findExact(
    attribution: Attribution,
    manifest: BatchManifest,
  ): Promise<CommittedReceipt | null> {
    return await this.sql.begin(async (tx) => {
      await tx.unsafe("set local role sherlock_ingest");
      const row = await findExactBeforeUpload(tx, attribution, manifest);
      return row ? receiptFromRow(row) : null;
    });
  }

  async commit(
    attribution: Attribution,
    manifest: BatchManifest,
    path: string,
    workloadClassHint: WorkloadClassHint,
  ): Promise<CommittedReceipt> {
    return await this.sql.begin(async (tx) => {
      await tx.unsafe("set local role sherlock_ingest");
      const lockIdentity = advisoryLockIdentity(attribution, manifest);
      await tx.unsafe("select pg_advisory_xact_lock(hashtextextended($1, 0))", [
        lockIdentity,
      ]);

      const existing = await findExactBatch(tx, attribution, manifest);
      if (existing) {
        const row = existing;
        return receiptFromRow(row);
      }

      await assertNoRangeConflict(tx, attribution, manifest);

      const batchId = crypto.randomUUID();
      const inserted = await tx.unsafe(
        `insert into telemetry.ingest_batches (
           id, workspace_id, person_id, collector_key, observed_native_session_id,
           observed_parent_native_session_id, source_provider, source_kind,
           source_stream_key, generation_key, generation_seq,
           start_offset, end_offset, source_byte_count, source_sha256,
           storage_path, storage_encoding, stored_byte_count, stored_sha256,
           record_count, first_occurred_at, last_occurred_at, codex_version,
           source_version, collector_version, contract_version,
           processing_class_hint
         ) values (
           $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13,
           $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25,
           $26, $27
         ) returning ${RECEIPT_COLUMNS}`,
        [
          batchId,
          attribution.workspace_id,
          attribution.person_id,
          attribution.collector_key,
          manifest.observed_native_session_id,
          manifest.observed_parent_native_session_id,
          manifest.source_provider,
          manifest.source_kind,
          manifest.source_stream_key,
          manifest.generation_key,
          manifest.generation_seq,
          manifest.start_offset,
          manifest.end_offset,
          manifest.source_byte_count,
          manifest.source_sha256,
          path,
          manifest.storage_encoding,
          manifest.stored_byte_count,
          manifest.stored_sha256,
          manifest.record_count,
          manifest.first_occurred_at,
          manifest.last_occurred_at,
          manifest.codex_version,
          manifest.source_version,
          manifest.collector_version,
          manifest.contract_version,
          workloadClassHint,
        ],
      );

      const records = manifest.records.map((record) => ({
        workspace_id: attribution.workspace_id,
        batch_id: batchId,
        record_index: record.record_index,
        source_start_offset: record.source_start_offset,
        source_end_offset: record.source_end_offset,
        record_sha256: record.record_sha256,
        native_type: record.native_type,
        native_payload_type: record.native_payload_type,
        occurred_at: record.occurred_at,
        parse_status: record.parse_status,
        native_record_start_offset: record.native_record_start_offset ?? null,
        native_record_end_offset: record.native_record_end_offset ?? null,
        native_record_sha256: record.native_record_sha256 ?? null,
        fragment_index: record.fragment_index ?? null,
        fragment_count: record.fragment_count ?? null,
      }));
      for (let offset = 0; offset < records.length; offset += 1_000) {
        const locatorBatch = records.slice(offset, offset + 1_000);
        await tx`insert into telemetry.native_records ${
          tx(
            locatorBatch,
            "workspace_id",
            "batch_id",
            "record_index",
            "source_start_offset",
            "source_end_offset",
            "record_sha256",
            "native_type",
            "native_payload_type",
            "occurred_at",
            "parse_status",
            "native_record_start_offset",
            "native_record_end_offset",
            "native_record_sha256",
            "fragment_index",
            "fragment_count",
          )
        }`;
      }
      return receiptFromRow(inserted[0] as Record<string, unknown>);
    });
  }
}

// Undefined schema/function or missing privileges mean the optional privacy
// schema is not deployed here; the function's own argument errors are client
// errors. Everything else stays an internal error.
export function exclusionsError(error: unknown): unknown {
  const code = (error as { code?: unknown })?.code;
  const message = (error as { message?: unknown })?.message;
  if (code === "3F000" || code === "42883" || code === "42501") {
    return new IngestError(
      "exclusions_unavailable",
      "owner exclusions are not available",
      503,
    );
  }
  if (code === "22023" && typeof message === "string") {
    return new IngestError(
      "invalid_exclusions",
      message === "owner_exclusions_unknown_person"
        ? "collector person is unknown"
        : "excluded_session_ids are invalid",
      400,
    );
  }
  return error;
}
