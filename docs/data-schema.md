# Sherlock v0 Data Architecture

Status: the Supabase database foundation, provider-aware JSONL collector drain,
asynchronous Codex and Claude Code normalizers, targeted versioned activity
reducer, append-only indexed frame-evidence projection, and workspace-scoped
dashboard Flame read API are implemented. Durable cross-version snapshot
resolution remains future work; frame projection activation is explicit.

Sherlock keeps raw telemetry immutable, database facts auditable, and product
views separate from source data. Ten source/product tables remain across two
private schemas, with one private operational queue table in `processing` and
one private Storage bucket.

## Sources of truth

Use these in order:

1. [`supabase/migrations`](../supabase/migrations) is authoritative for exact
   columns, constraints, indexes, roles, grants, and bucket configuration.
2. [`supabase/tests/database/schema.test.sql`](../supabase/tests/database/schema.test.sql)
   verifies the security and integrity properties on a real database.
3. This document explains responsibilities, relationships, and application
   behavior that SQL alone cannot enforce.

Do not copy the migration's full column or index lists into this document.
Keeping one exact definition prevents the architecture notes from drifting.

## Implemented foundation

- Supabase local configuration targets PostgreSQL 17.
- `telemetry` stores source receipts, native record locators, and normalized
  facts.
- `analytics` stores rebuildable activity projections.
- Both schemas are private and excluded from the configured Data API schemas.
- `public`, `anon`, and `authenticated` have no access to either schema or its
  tables and sequences.
- The private `telemetry-raw` bucket accepts gzip and binary objects up to
  50 MiB.
- Five no-login database roles separate ingest, normalization, reduction,
  frame projection, and reads.
- Database assertions cover the core schema, grants, bucket, and
  representative integrity failures.
- The collector and ingest function implement the versioned immutable
  batch and committed-receipt contract described below.
- The ingest request durably enqueues work and returns its existing receipt
  without waiting for normalization.
- The worker dispatches every native record to the immutable provider-specific
  `sherlock.codex-rollout.v4` or `sherlock.claude-code-transcript.v1`
  normalizer, then reduces only affected sessions into append-only
  `sherlock.activity.v1` span revisions. Each normalizer reads its provider's
  hook batches through a separate hook projection (`codex/hook` carries
  rolloutless Codex forks; see `telemetry-processing.md`).
- It also projects payload-free activity and prompt selections with one
  bounded, fingerprinted session receipt per run. An owner-written activation
  fact gates dashboard cutover after the current window is proven.
- PostgreSQL automatically indexes bounded message excerpts as normalized
  event rows are inserted.

The migration does not create Storage object policies or a user-facing
permission model. Future services must connect server-side and assume only the
appropriate database role. If a private table is ever exposed through the Data
API, add explicit grants and row-level security together.

## Target data flow

```mermaid
flowchart LR
    C["Collector"] --> O["Private source object"]
    O --> B["telemetry.ingest_batches"]
    B --> N["telemetry.native_records"]
    N --> Q["processing.telemetry_jobs"]
    Q --> E["Worker → telemetry.events"]
    E --> A["analytics.activity_spans"]
    E --> P["Worker frame projector"]
    P --> R["analytics.frame_projection_receipts"]
    P --> F["analytics.frame_evidence_revisions"]
    F --> D["Dashboard Flame read API"]
    N --> T["Future transcript reader"]
```

The drain puts complete source bytes in Storage. PostgreSQL contains
immutable receipts and locators plus versioned interpretations. Complete
prompts, messages, reasoning, tool payloads, and native JSON do not belong in
database columns.

## Source, product, and operational tables

| Table | Responsibility | Writer behavior |
| --- | --- | --- |
| `telemetry.workspaces` | Team and tenant boundary | Provisioned administratively |
| `telemetry.people` | Stable human attribution inside a workspace; `left_at` marks someone who left (the board stops listing them, nothing is deleted) | Server resolves normalized email and refreshes declared profile fields; `left_at` is set only through migrations |
| `telemetry.sessions` | Current cache for one provider-native execution stream | Normalizer may insert and update |
| `telemetry.ingest_batches` | Receipt for one committed source byte range and Storage object | Ingest may insert only |
| `telemetry.native_records` | Exact locator and parse status for each native record | Ingest may insert only |
| `telemetry.events` | Versioned semantic projections of native records | Normalizer may insert only |
| `analytics.activity_spans` | Versioned, rebuildable activity intervals | Reducer may insert only |
| `analytics.frame_projection_receipts` | Bounded, fingerprinted proof of one session source state consumed by a frame version | Frame projector may insert only |
| `analytics.frame_evidence_revisions` | Payload-free activity and prompt selection revisions tied to source events and receipts | Frame projector may insert only |
| `analytics.normalizer_cutovers` | Immutable workspace source-version boundary | Owner inserts once; application roles read only |
| `analytics.frame_projection_activations` | Explicit proven projection facts by workspace and version | Owner inserts once; application roles read only |
| `processing.telemetry_jobs` | Mutable leases, retries, workload class, and terminal outcomes | Ingest trigger inserts; the worker transitions with fencing |

Append-only behavior is enforced for application roles through grants. A
database owner can still perform administrative maintenance and therefore
remains outside the application trust boundary.

### Relationships

```mermaid
erDiagram
    WORKSPACES ||--o{ PEOPLE : contains
    WORKSPACES ||--o{ SESSIONS : contains
    PEOPLE ||--o{ SESSIONS : owns
    PEOPLE ||--o{ INGEST_BATCHES : attributed_to
    INGEST_BATCHES ||--o{ NATIVE_RECORDS : indexes
    NATIVE_RECORDS ||--o{ EVENTS : projects_to
    SESSIONS o|--o{ EVENTS : groups
    SESSIONS ||--o{ ACTIVITY_SPANS : summarizes
    PEOPLE ||--o{ ACTIVITY_SPANS : attributes
    EVENTS ||--o{ ACTIVITY_SPANS : evidences
```

Repeated `workspace_id` values use composite foreign keys where facts cross
tables. This prevents a child row from citing a person, session, batch, record,
or event from another workspace. A span's session and copied person must match
one session row, and span evidence is constrained to that same session.

### Sessions are mutable caches

A session represents one native Codex execution stream. Primary tasks and
workers are separate sessions. Resumes with the same native session ID update
the same row; a new native session ID creates another row and may share a
`native_thread_id`.

Resolved parent, role, title, repository, branch, working directory, model, and
time bounds are current caches. Historical queries must use versioned events
and spans rather than assuming those cached values were always true.

The first successfully normalized batch for a native session must determine
its person. A later batch with different immutable person attribution is an
application error; it must not rewrite `sessions.person_id`.

### Ingest batches and native records are source facts

An ingest batch identifies a non-empty half-open byte range `[start, end)`, its
explicit source provider and kind, source and stored hashes, Storage path,
encoding, generation, record count, and server-resolved person attribution.
Its `person_id` is fixed at commit time and is never inferred again from
mutable identity configuration.

Native records locate every source record, including unknown or malformed
ones. They remain separate from events because one native record may produce
multiple semantic events and later normalizer versions may reinterpret it.
A record above 16 MiB, including one above 100 MiB, uses deterministic 4 MiB
`parse_status = fragment` rows. Each stores the original logical range/hash and
its index/count, while the payload remains in immutable Storage objects. The
existing int4 `fragment_count` bounds the logical range to `(2^31 - 1) * 4 MiB`;
there is no 100 MiB schema constraint. Per-batch source/stored limits remain
16/17 MiB (the bucket permits 50 MiB objects). No reassembly or JSON parsing is
required by ingest or the worker; each fragment projects as an explicit
`unknown/native_fragment` event with no conversation text. No source gap is
silently acknowledged and no omission marker is used.

The database enforces hashes, positive ranges and sizes, controlled values,
uniqueness, and tenant-consistent foreign keys. The drain must enforce the
cross-row stream rules described below.

### Events are versioned interpretations

Events are sparse, typed projections. Fields required by activity, usage,
health, lineage, and transcript queries are columns; small non-query labels may
use bounded JSON. Full content is retrieved through the native record and its
batch object.

`(source_record_id, normalizer_version, projection_index)` identifies one
projection. `session_id` is nullable because collector-only or unresolved
records may not yet have semantic session attribution. Unknown or irrelevant
records still need an `unknown` or `ignored` event so normalization coverage is
observable.

Normalizer versions must be immutable build or content identifiers. Mutable
aliases such as `latest` cannot reproduce an older interpretation. Codex v1
rows are retained beside v2 rows; v2 keeps the native `user` role but records
machine-injected envelopes as `message_origin = 'runtime_context'` instead of
rewriting them into human prompt facts.

Codex v3 classifies `codex_internal_context` and the existing reserved runtime
envelopes in both user-message representations. The queue migration routes each
new Codex upload to v3, including uploads in existing sessions. Previously queued
jobs and v1/v2 facts keep their original versions; no normalization replay occurs.

Codex v4 retains v3 runtime classification and additionally projects native
`token_usage_record.payload.usage` as a non-cumulative `usage` event with
`usage_scope = response`. Its logical key is `usage:response:<response_id>`
and its stream key includes the canonical session scope and response ID. Missing
response IDs or invalid counters yield an auditable `unknown` event with an error
code. `turn_token_usage` and `thread_token_usage` overlap the response increment;
they stay in immutable raw Storage, rather than becoming additional usage facts.
Every projection retains its exact `source_record_id`. Duplicate response
occurrences remain source facts and collapse to the earliest canonical response
in readers, including copies in later transport generations.

Codex hook batches (`source_kind = 'hook'`) are interpreted at the same Codex
normalizer versions. Their events keep `source_kind = 'hook'` and
`source_priority = 90`, carry `dispatch_event_name` and `payload_sha256` in
`attributes`, and never produce `session_scm` facts.

For both v4 `token_count` and native response usage, inclusive Codex input is
split into uncached input and cached input. Cached input includes cache reads
plus `cache_write_input_tokens`, matching Claude
`cache_read_input_tokens + cache_creation_input_tokens`. Writes are a subset of
Codex input, so they are subtracted from uncached input, never added to native
total tokens; the write count is also retained in bounded attributes. Missing
writes mean zero; invalid/negative writes or read+write exceeding inclusive
input reject usage. Inclusive output is split into output and reasoning as
before. The source mapping is the official [Codex Responses parser](https://github.com/openai/codex/blob/main/codex-rs/codex-api/src/sse/responses.rs).

MCP usage reconciliation v2 prefers valid, non-replay `token_count` facts for
the **entire session** whenever any supported token-count stream exists, even
outside the requested window. Native response increments contribute only in
sessions with no token-count facts. This conservative rule cannot silently
combine overlapping streams; it intentionally does not fill gaps in a partial
token-count session. A later counter arrival may revise a prior fallback answer.
Coverage applies the same choice and response deduplication. Across an old/v4
cumulative boundary, inclusive total/output remain comparable, while input/cache
component baselines are unknown for that transition. Readers retain measured
prefixes and mark those components partial instead of reporting a false counter
regression or adding the cumulative total again. Reprocessing the complete
session with v4 restores comparable component baselines.

The v4 routing migration changes only new jobs. Old jobs and v1–v3 outputs remain
reproducible and untouched. Readers/projectors prefer v4 per source record, then
v3, then the existing v1/v2 cutover rule. Frame v5 keeps the same message/activity
interpretation: v4 changes usage only, which is not frame evidence. Its live
source receipts accept v4; issued raw snapshot tokens retain their frozen
normalizer universes; new raw tokens v7 include v4 without expanding issued
v4/v5 tokens. Historical raw normalization is optional and explicit; see
[the v4 operator procedure](telemetry-processing.md#codex-v4-usage-rollout-and-optional-backfill).

### Activity spans are rebuildable

Activity spans are append-only revisions of logical intervals. A later row
with the same `span_key` and activity version supersedes an earlier row for a
newer event cutoff. Tombstones remove intervals for newer snapshots without
deleting history.

Spans copy the person, role, and event-time project dimensions needed by Flame
queries so those queries do not depend on mutable session caches. They are
still derived data: selected events plus an immutable `activity_version` must
be sufficient to rebuild them.

Flame bucket aggregates remain response-time values, but their canonical
evidence selection is precomputed. Each projection receipt records the maximum
event ID and exact count of all committed, non-replay events from the accepted
frame normalizer versions in that session. It also records the observed
session `updated_at`, queue generation, and half-open time coverage. The source
state SHA-256 fingerprints the bounded evidence and effective session state
actually selected by that run. Evidence revisions retain exact
tenant, session, person, receipt, source-event, effective-role, display-time,
summary-eligibility, and prompt-identity facts without copying excerpts or raw
payloads.

`frame-evidence-v1` deliberately chooses one semantic winner across the
projector's bounded session window. `frame-evidence-v2` preserves that activity
policy and adds stable native `response_item` / `message` human-user items as
prompt evidence when a rollout omitted the separate `user_message` envelope.
`frame-evidence-v3` consumed Codex v2 globally but was never activated.
`frame-evidence-v4` keeps those prompt identities and selects Codex v1 for
sessions before the immutable workspace cutover and v2 after it. In v2, a
native user-role item is explicitly classified as `human` or
`runtime_context`. Reserved Codex envelope names and legacy runtime prefixes are
classified once during normalization; projectors and dashboard reads no longer
interpret stored excerpt text. A new envelope name requires a new normalizer
version instead of a broader text heuristic. Frame v5 accepts v3 plus the existing v4-selected legacy facts, preferring v3
when a source record has both interpretations. It shares Codex message identity
across the upload cutover so two representations remain one prompt. Only v5 is
produced by the current worker; existing v4 receipts remain readable. Raw snapshot
tokens v4 include Codex v3, while raw tokens v3 retain their original v2/Claude
source universe and grouping.

All versions deduplicate by native
prompt identity; later frames prefer an existing envelope-backed source when both
representations are present. This stabilizes
duplicate identity over time while keeping the semantic change versioned and
auditable.

Corrections append tombstones or replacement revisions; application roles
cannot update or delete history. Reads select the latest revision visible in
the publication's PostgreSQL snapshot before grouping it into buckets. The
stable selection identity is evidence kind plus source event within one
workspace, session, and immutable frame version. A parent repair must requeue
every repaired child even at the same event cutoff because the stored actor
role is the effective display role. Owner-written activation is allowed only
after a repeatable-read proof matches every relevant session's current maximum
event ID, event count, and `updated_at` to its latest receipt. The count catches
late lower-ID commits; `updated_at` catches parent and start-state repairs. The
proof also requires every native record in each relevant immutable batch to
have a derived event at the current provider normalizer version.
The unique workspace/version activation is a permanent capability fact queried
by existence, not a latest-state trail or a mutable feature flag. Rollback stops
minting new projection-backed tokens without deleting that fact or projection
history. Existing v1 tokens continue using their raw read path through their
bounded lifetime; already-issued v2 tokens remain on the projection path until
their normal 25-hour expiry when that reader remains deployed, and a dashboard
rollback without v2 support must reject them rather than change their source.

## Database roles

| Role | Access |
| --- | --- |
| `sherlock_ingest` | Read workspace, person, batch, and native-record metadata; insert batches and native records |
| `sherlock_normalizer` | Read telemetry; insert/update session caches; insert events |
| `sherlock_reducer` | Read sessions and normalized events; select/insert activity spans |
| `sherlock_frame_projector` | Read sessions/events and only the native/batch columns needed for canonical representation pairing; select/insert frame receipts and revisions |
| `sherlock_reader` | Read telemetry and analytics; no writes |
| `sherlock_presence_reader` | EXECUTE on the `heartbeat_api.*` read functions only (presence, people, tokens, timeline, `person_sessions`, `hourly_sessions`); no table access |
| `heartbeat_leaf_login` | Login for the Cosmos Heartbeat leaf (e3-heartbeat); member of `sherlock_presence_reader` only, read-only, 15 s statement timeout, 10 connections. Password set out of band as a SCRAM verifier, never in migration history |

The ingest role cannot write events or spans. The normalizer cannot write spans.
The reducer cannot read raw receipts or native locators, change session caches
or events, or update/delete spans. The frame projector can read only bounded
record adjacency, native type, collector, stream, and generation metadata; it
cannot read source fingerprints or object locations, update/delete projection
history, or activate itself. The reader cannot write any fact. These grants
separate collection, interpretation, reduction, projection, and product reads.
The `sherlock_worker_login` role has `NOINHERIT` and may explicitly assume the
reader for the bearer-gated Bonaparte MCP pilot. MCP transactions are
additionally declared read-only, and any downstream prompt feedback remains an
ephemeral agent response rather than a database fact. Principal-scoped
authorization is outside the v1 evidence contract.

## Implemented JSONL drain contract

`sherlock.rollout-batch.v1` and `sherlock.committed-receipt.v1` implement these
application rules without changing the immutable source-table contract:

1. Scope the public endpoint from the normalized declared email using the
   server-configured E3 and Sixty Four workspace IDs. Reject every other exact
   domain, resolve one `person_id` per workspace/email, and derive a
   machine-specific `collector_key` from the email plus persistent installation
   UUID. Never accept client-supplied IDs.
2. Durably spool a source chunk and its encoded object once. Retries must reuse
   the exact bytes rather than recompressing them.
3. Upload to a content-addressed path with overwrite disabled. If the object
   already exists, verify its stored size and hash before continuing.
4. In a short database transaction, lock the source stream and recheck the
   requested range. An exact identity, range, and hash retry returns the
   existing receipt; overlaps, conflicting hashes, and inconsistent generation
   mappings are rejected.
5. Insert the batch and all native-record locators atomically. Validate that
   record ranges are ordered, unique, contained by the batch, and equal the
   declared record count.
6. Return a versioned committed receipt containing the stable stream,
   generation, byte range, hashes, batch ID, and server-resolved attribution.
7. Delete the local spool item only after every receipt identity field matches.
   A successful Storage upload alone is not an acknowledgement.

Storage and database writes cannot be one transaction. Recovery must converge
in both expected failure windows:

- Storage succeeded but the database failed: verify the existing object and
  retry the database insert.
- The database committed but the response was lost: return the existing exact
  receipt.

An orphaned object from a rejected conflict is operational cleanup, not a
queryable telemetry fact.

## Implemented asynchronous normalization contract

The immutable object is written first. One database transaction then inserts
the batch, native locators, and an `AFTER INSERT` queue row. The existing receipt
returns after that durable acceptance. The worker re-downloads and revalidates the
object, upserts the session cache, and inserts one versioned event for every
native record. Normalization jobs are unique by workspace, batch, and target
normalizer version. The immutable cutover selects v1 for new batches belonging
to an existing pre-cutover session and v2 for post-cutover sessions; no
historical Codex backfill is required or enqueued. For records already accepted
during the transition, frame v4 prefers v1 and falls back to an existing v2 fact
only when that record has no v1 projection. The worker then coalesces the latest
event cutoff into one targeted reduction job per affected session. The unique source-record/version/projection
key prevents duplicate events, and a coverage check rejects incomplete
projections.

Queue claims use `FOR UPDATE SKIP LOCKED`, visibility deadlines, heartbeats,
and fencing tokens. Caught failures retry with capped exponential backoff;
exhausted attempts remain inspectable as `failed`. Separate live/backfill
capacity prevents historical work from starving current ingestion.

The first version recognizes session metadata, turn context, user and assistant
messages, cumulative token usage, reasoning, common tool calls/results,
lifecycle records, native errors, and malformed/unknown records. Cumulative
usage separates cached input and reasoning output from the inclusive native
totals. Codex v2 additionally classifies native user-role response items as
submitted human prompts or injected runtime context. Unknown records still
produce observable `unknown` events.

Only the bounded message excerpt is copied into PostgreSQL and indexed with a
partial GIN full-text index. Full prompts, responses, reasoning, tool payloads,
and native JSON remain solely in immutable Storage and are recoverable through
their native-record locators.

The endpoint is intentionally unauthenticated. Anyone who knows its URL can
submit a valid batch and declare a name, GitHub login, and email; those values
are not proof of identity or email control. Batch `person_id` remains immutable
after commit, and two installations declaring the same normalized email resolve
to the same person.

## Implemented activity reducer contract

The worker calls the reducer only for coalesced session IDs affected by
normalized batches.
`scripts/reduce-activity.ts` remains an explicit repair command, not a scheduler
or public API. It can capture a workspace event bound for manual rebuilds. The
targeted path pages a session's events by event ID, derives spans in memory,
then appends changed revisions in one short transaction per session. The
transaction assumes only `sherlock_reducer`, takes one transaction advisory lock
keyed by workspace, activity version, and session, and verifies any conflict row
byte-for-byte. Reducer failure cannot roll back or destabilize raw ingest or
normalization.

For one pinned immutable normalizer version, canonical selection:

1. excludes `is_replay = true`;
2. partitions events with both keys by session, canonical scope, logical event
   key, and event kind;
3. chooses source priority descending, then `occurred_at` ascending with nulls
   last, then event ID ascending; and
4. keeps every event without both canonical keys. It never deduplicates by
   content hash.

`sherlock.activity.v1` implements only timing supported by current Codex events.
Turn evidence with a `turn_id` uses lifecycle start/complete when available,
otherwise the canonical human message and terminal final response. Unkeyed task
lifecycle events pair FIFO. Tool calls/results pair by native call ID. A valid
increasing pair becomes an interval. An unpaired completed signal or
invalid-order pair becomes a one-second inferred point. An incomplete start
becomes a one-second `detected_open` provisional observation, which is passive
and must not be counted as exact active duration. Missing occurrence time falls
back to observed time and then server receipt time with the boundary marked
estimated; the reducer never uses `now()`.

Even paired v1 intervals have `confidence = inferred`: source timestamps record
boundary signals, not monotonic execution time or continuous attention.

Primary, worker, guardian, and automation sessions use identical rules and
remain separate sessions. Spans copy role and project from event evidence, copy
person from the owning session, retain start/end/cutoff event foreign keys, and
use session-namespaced logical keys. A later cutoff can append a corrected row
under the same key; a vanished interval gets a tombstone. Unchanged rows add no
revision, exact reruns are no-ops, and concurrent same-session attempts
converge.

The command supports a single-session bounded rebuild or a workspace rebuild:

```sh
SUPABASE_DB_URL=... deno run --allow-env --allow-net \
  scripts/reduce-activity.ts --workspace <uuid> \
  --normalizer-version sherlock.codex-rollout.v2 \
  --activity-version sherlock.activity.v1 \
  --through-event-id <id>
```

Omitting `--through-event-id` captures the greatest currently visible event ID
once at command start. This is a rebuild bound, not a durable incremental
watermark: global identity allocation does not prove commit order. Until
contiguous publication cutoffs exist, rerun bounded sessions/workspaces to pick
up a late commit. Algorithm changes use a new immutable activity version.
Rollback means stop producing/reading the new version; prior version rows are
untouched. Rebuild means rerun the desired scope and bound, never update or
delete source facts.

## Deferred application behavior

The current implementation does not yet provide:

- activity-version activation;
- signed durable snapshot tokens and contiguous publication cutoffs (the
  dashboard's bounded MVCC visibility receipt only pins append-only event rows
  between its aggregate and prompt-detail reads);
- transcript, usage, health, or coverage APIs.

Implement each behavior in service code with integration tests. Do not describe
it as a database guarantee until a constraint or verified transaction protocol
actually enforces it.

## Conventions

- Entity IDs are UUIDs; high-volume append-only fact IDs are identity
  `bigint`s.
- Times are `timestamptz`. Source, observed, and server-received times remain
  distinct.
- Time and byte ranges are half-open: `[start, end)`.
- SHA-256 values are lowercase hexadecimal.
- Required identity text is non-empty.
- JSON is bounded and cannot replace typed fields used by core queries.
- Provider identity and source kind are immutable batch facts. Provider-specific
  interpretations use separate normalizer and role versions.
- Use keyset pagination for ordered fact reads.
- Do not partition until measured scale or retention work justifies it.

## Deferred

- end-user membership, authorization policies, and Data API read surfaces;
- separate installation, thread, run, edge, or classification tables;
- stored Flame frames, daily aggregates, builds, or snapshots;
- editable project and repository catalogs;
- incidents, alerts, transcript search, embeddings, and recommendations;
- warehouse export and partitioning.
- durable product snapshot cursors and generalized job orchestration;
- native wall/monotonic-duration precedence, hook tails, and presence streams
  until normalized events actually provide that evidence.

Deferring the user-facing permission model does not defer service
authentication, immutable attribution, or write isolation.

## Verification

After a schema change, rebuild or migrate a clean database and run the commands below.
`--linked` means the Supabase copy; for the live database run the same test file with
`psql` on Cloud SQL ([gcp-hosting.md](gcp-hosting.md#database)).

```sh
supabase db query --linked --file supabase/tests/database/schema.test.sql
supabase db lint --linked --schema telemetry,analytics --level warning --fail-on error
supabase db advisors --linked --type all --level warn --fail-on error
```

The migration and tests must change together whenever the implemented contract
changes.
