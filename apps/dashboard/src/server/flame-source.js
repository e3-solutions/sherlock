import { readRecovery, mergeRecoveredTimeline, recoveredIntervalWork } from "./thread-activity-recovery.js";
import postgres from "postgres";
import { buildFrameOverview, getOverviewAuthorization, filterAuthorizedOverview, limitFrameOverviewPayload } from "../shared/frame-overview.js";

export const BUCKET_COUNT = 144;
export const BUCKET_MS = 10 * 60 * 1000;
// Keep this immutable reader contract aligned with the worker's frame version.
// The dashboard Docker build context is apps/dashboard, so it cannot import the
// repository-level worker module at runtime.
export const FRAME_VERSION = "frame-evidence-v5";
export const PREVIOUS_FRAME_VERSION = "frame-evidence-v4";
// V5 reads new v3 uploads alongside existing legacy facts. Keep issued v4
// and older v2 work tokens readable through the projection handoff.
export const COMPATIBLE_WORK_FRAME_VERSION = "frame-evidence-v2";
export const LEGACY_CODEX_NORMALIZER_VERSION = "sherlock.codex-rollout.v1";
export const NORMALIZER_VERSION = "sherlock.codex-rollout.v2";
export const CORRECTED_CODEX_NORMALIZER_VERSION = "sherlock.codex-rollout.v3";
export const CLAUDE_NORMALIZER_VERSION = "sherlock.claude-code-transcript.v1";
// Frozen source universe for raw v3 snapshot tokens. Add a new token version
// before changing either provider version.
export const PREVIOUS_NORMALIZER_VERSIONS = Object.freeze([
  NORMALIZER_VERSION,
  CLAUDE_NORMALIZER_VERSION,
]);
export const CODEX_V3_NORMALIZER_VERSIONS = Object.freeze([
  ...PREVIOUS_NORMALIZER_VERSIONS,
  CORRECTED_CODEX_NORMALIZER_VERSION,
]);
export const NORMALIZER_VERSIONS = Object.freeze([
  ...CODEX_V3_NORMALIZER_VERSIONS,
  "sherlock.codex-rollout.v4",
]);
export const LEGACY_NORMALIZER_VERSIONS = Object.freeze([
  LEGACY_CODEX_NORMALIZER_VERSION,
  CLAUDE_NORMALIZER_VERSION,
]);
export const FRESHNESS_NORMALIZER_VERSIONS = Object.freeze([
  "sherlock.codex-rollout.v4",
  CORRECTED_CODEX_NORMALIZER_VERSION,
  LEGACY_CODEX_NORMALIZER_VERSION,
  NORMALIZER_VERSION,
  CLAUDE_NORMALIZER_VERSION,
]);
export const DATABASE_ROLE = "sherlock_reader";
const DEFAULT_STATEMENT_TIMEOUT_MS = 20_000;
const TIMELINE_STATEMENT_TIMEOUT_MS = 120_000;
const FRESHNESS_STATEMENT_TIMEOUT_MS = 10_000;
export const FRESHNESS_DELAY_MS = 5 * 60 * 1000;
const LEGACY_SNAPSHOT_TOKEN_VERSION = "v1";
const LEGACY_PROJECTION_SNAPSHOT_TOKEN_VERSION = "v2";
const PROJECTION_SNAPSHOT_TOKEN_VERSION = "v6";
export const ORIGIN_CLASSIFICATION_VERSION = "bonaparte-origin-v1";
const PREVIOUS_RAW_SNAPSHOT_TOKEN_VERSION = "v3";
const UNCLASSIFIED_RAW_SNAPSHOT_TOKEN_VERSION = "v4";
const CLASSIFIED_PREVIOUS_RAW_SNAPSHOT_TOKEN_VERSION = "v5";
const RAW_SNAPSHOT_TOKEN_VERSION = "v7";
const WORK_CURSOR_VERSION = "v1";
const MAX_SNAPSHOT_TOKEN_LENGTH = 8_192;
const MAX_WORK_CURSOR_LENGTH = 512;
const PG_SNAPSHOT_PATTERN = /^\d+:\d+:(?:\d+(?:,\d+)*)?$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const UNKEYED_PROMPT_MATCH_SECONDS = 2;
export const UNKEYED_PROMPT_REPRESENTATION_MILLISECONDS = 100;
export const ASSISTANT_REPRESENTATION_MATCH_SECONDS = 3;
export const ACTIVITY_REPRESENTATION_NEIGHBORHOOD_SECONDS =
  ASSISTANT_REPRESENTATION_MATCH_SECONDS * 2;
export const INTERVAL_WORK_LIMIT = 200;
export const INTERVAL_PROMPT_LIMIT = 200;
export const DEFAULT_WORK_DETAIL_LIMIT = 50;
export const MAX_WORK_DETAIL_LIMIT = 100;
export const MCP_PROMPT_EVIDENCE_LIMIT = 5;
export const PREFERRED_DASHBOARD_EMAIL_DOMAIN = "e3group.ai";
export const SIXTYFOUR_DASHBOARD_EMAIL_DOMAIN = "sixtyfour.ai";
const INTERNAL_CONTEXT_PREFIXES = Object.freeze([
  "<recommended_plugins>",
  "<in-app-browser-context",
  "<app-context",
  "<skills_instructions",
  "<permissions instructions",
  "<permissions_instructions>",
  "<environment_context>",
  "<collaboration_mode>",
  "<apps_instructions>",
  "<plugins_instructions>",
  "<codex_delegation>",
  "<heartbeat>",
  "<turn_aborted>",
  "<automation",
  "<skill>",
  "# AGENTS.md instructions",
  "# Bonaparte Implementation",
  "The configured soft phase budget has expired.",
]);
// Product discovery and work labels may omit new runtime envelopes without
// changing the canonical prompt universe of already-issued snapshot tokens.
export const WORK_CONTEXT_PREFIXES = Object.freeze([
  ...INTERNAL_CONTEXT_PREFIXES,
  "<external_codex_apps_open_page>",
  "The following is the Codex agent history",
]);
export function validateDashboardEmailDomain(value) {
  if (![PREFERRED_DASHBOARD_EMAIL_DOMAIN, SIXTYFOUR_DASHBOARD_EMAIL_DOMAIN].includes(value)) {
    throw new TypeError("SHERLOCK_DASHBOARD_EMAIL_DOMAIN must be e3group.ai or sixtyfour.ai");
  }
  return value;
}

function nativeItemTimestamp(column) {
  return `case
    when ${column} ~ '^[a-z][a-z0-9]*_[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
    then to_timestamp((
      ('x' || replace(substring(${column} from '[0-9a-f]{8}-[0-9a-f]{4}'), '-', ''))::bit(48)::bigint
    ) / 1000.0)
    else null
  end`;
}

function internalContextPrefixExclusion(column, prefixes = INTERNAL_CONTEXT_PREFIXES) {
  return prefixes.map((prefix) =>
    `left(btrim(${column}), ${prefix.length}) <> '${
      prefix.replaceAll("'", "''")
    }'`
  ).join("\n       and ");
}

function nativePromptContentPredicate(column) {
  return `${column} is not null and btrim(${column}) <> ''
     and (e.normalizer_version <> '${LEGACY_CODEX_NORMALIZER_VERSION}' or (
       ${internalContextPrefixExclusion(column)}
     ))`;
}

function dashboardSummaryContentPredicate(column) {
  return `${column} is not null and btrim(${column}) <> ''
       and ${internalContextPrefixExclusion(column, WORK_CONTEXT_PREFIXES)}`;
}

// Raw v4 tokens share Codex identity across the upload cutover. Older token
// versions keep their original source universe and canonical grouping.
function canonicalNormalizerSql() {
  return `case when '${CORRECTED_CODEX_NORMALIZER_VERSION}' = any(p.normalizer_versions)
    and e.normalizer_version like 'sherlock.codex-rollout.%'
    then 'codex' else e.normalizer_version end`;
}

// Read session-visible annotations once per query. Calling a lookup function
// for every event repeats source-session privacy checks and can exhaust the
// timeline timeout on a busy day.
function automatedClassificationCte({ snapshotVisible = false, end = "p.end_at" } = {}) {
  return `run_classifications as materialized (
    select c.id, c.session_id, c.effective_start, c.effective_end, c.classification
      from analytics.bonaparte_run_classifications c cross join p
     where c.workspace_id = p.workspace_id
       and c.effective_end > p.start_at and c.effective_start < ${end}
       ${snapshotVisible ? "and pg_visible_in_snapshot(c.xmin::text::xid8, p.snapshot)" : ""}
  )`;
}

function isAutomatedSql(alias) {
  return `coalesce((select c.classification = 'automated_run'
    from run_classifications c
    where c.session_id = ${alias}.session_id
      and ${alias}.observed_at >= c.effective_start
      and ${alias}.observed_at < c.effective_end
    order by c.id desc limit 1), false)`;
}

function activityCte({ joins = "" } = {}) {
  return `
activity_candidates as materialized (
  select s.person_id, e.id, e.session_id,
         s.started_at session_started_at,
         case when e.actor_role = 'unknown' and s.parent_session_id is not null
              then 'worker' else e.actor_role end actor_role,
         e.event_kind, e.event_subtype,
         coalesce(
           ${nativeItemTimestamp("e.native_item_id")},
           coalesce(e.occurred_at, e.observed_at, e.server_received_at)
         ) observed_at,
         case when e.canonical_scope_key is not null and e.logical_event_key is not null
              then row_number() over (
                partition by e.session_id, e.canonical_scope_key,
                             ${canonicalNormalizerSql()}, e.logical_event_key, e.event_kind
                order by e.source_priority desc, e.occurred_at asc nulls last, e.id
              )
              else 1 end canonical_rank
    from telemetry.events e
    join telemetry.sessions s
      on s.workspace_id = e.workspace_id and s.id = e.session_id
    ${joins}
    cross join p
   where e.workspace_id = p.workspace_id
     and e.normalizer_version = any(p.normalizer_versions)
     and not e.is_replay
     and e.actor_role <> 'automation'
     and e.event_kind in (
       'message', 'reasoning', 'tool_call', 'tool_result', 'agent_spawn',
       'agent_message', 'lifecycle', 'error'
     )
     and (
       e.event_kind <> 'message'
       or e.native_item_id is not null
       or e.event_subtype = 'user_message'
     )
     and (
       e.event_kind <> 'lifecycle'
       or e.event_subtype in ('task_started', 'task_complete', 'turn_started', 'turn_complete')
     )
     and coalesce(
       ${nativeItemTimestamp("e.native_item_id")},
       coalesce(e.occurred_at, e.observed_at, e.server_received_at)
     ) >= p.start_at
     and coalesce(
       ${nativeItemTimestamp("e.native_item_id")},
       coalesce(e.occurred_at, e.observed_at, e.server_received_at)
     ) < p.read_at
), activity_events as materialized (
  select person_id, session_id, actor_role, observed_at,
         ${isAutomatedSql("activity_candidates")} is_automated_run
    from activity_candidates
   where canonical_rank = 1
     and actor_role <> 'guardian'
     and observed_at >= date_trunc('milliseconds', session_started_at)
)`;
}

// The board hides a person who has left (telemetry.people.left_at) once the
// viewed window starts at or after that time. Earlier windows still show them,
// and their rows and sessions are never removed. MCP reads do not use this.
export function presentInWindowSql(person, windowStart) {
  return `(${person}.left_at is null or ${person}.left_at > ${windowStart})`;
}

function peopleSql({ boardWindowStart = null } = {}) {
  return `
select pe.id::text as person_id,
       coalesce(nullif(btrim(pe.display_name), ''), pe.identity_key) as display_name
  from telemetry.people pe
 where pe.workspace_id = $1
   and pe.github_id is distinct from 'sherlock-smoke'
   and split_part(pe.email, '@', 2) = $3
   and split_part(pe.email, '@', 3) = ''${boardWindowStart === null ? "" : `
   and ${presentInWindowSql("pe", boardWindowStart)}`}
 order by lower(coalesce(nullif(btrim(pe.display_name), ''), pe.identity_key)), pe.id
 limit $2
`;
}

// Everyone in the workspace domain, including people who have left.
export const PEOPLE_SQL = peopleSql();
// The board roster for the window that starts at $4.
export const BOARD_PEOPLE_SQL = peopleSql({ boardWindowStart: "$4::timestamptz" });

/** Start of the 24-hour board window that ends at the last 10-minute boundary. */
export function boardWindowStart(read) {
  const endMs = Math.floor(asDate(read).getTime() / BUCKET_MS) * BUCKET_MS;
  return new Date(endMs - BUCKET_COUNT * BUCKET_MS);
}

function hasLeftBy(leftAt, windowStart) {
  return leftAt !== null && leftAt !== undefined &&
    asDate(leftAt).getTime() <= windowStart.getTime();
}

// left_at lets the receipt drop the same people the timeline roster hides;
// the browser requires both rosters to match exactly.
export const FRESHNESS_SQL = `
select f.read_at, f.raw_watermark, f.canonical_watermark,
       f.oldest_pending_normalize, f.pending_normalize_count,
       f.person_id::text, f.latest_canonical_activity, pe.left_at
  from analytics.read_dashboard_freshness($1, $2, $3, $4) f
  left join telemetry.people pe
    on pe.workspace_id = $1 and pe.id = f.person_id
`;

function promptsCte({
  candidatePredicate = "",
  contentColumns = "",
  visibilityPredicate = "",
} = {}) {
  return `
prompt_candidates as materialized (
  select s.person_id, e.id, e.session_id, e.canonical_scope_key,
         e.logical_event_key, e.turn_id, e.normalizer_version, e.event_kind,
         ${canonicalNormalizerSql()} canonical_normalizer_version,
         e.event_subtype, e.source_priority,
         e.native_item_id, e.content_sha256,
         (e.message_origin = 'human'
          and ${nativePromptContentPredicate("e.content_excerpt")})
           native_prompt_candidate,
         nr.batch_id source_batch_id, nr.record_index source_record_index,
         nr.source_start_offset, nr.source_end_offset,
         nr.native_type source_native_type,
         nr.native_payload_type source_native_payload_type,
         ib.collector_key source_collector_key,
         ib.source_kind, ib.source_stream_key,
         ib.generation_key, ib.generation_seq${contentColumns},
         e.occurred_at source_occurred_at,
         coalesce(e.occurred_at, e.observed_at, e.server_received_at) source_observed_at,
         case when e.canonical_scope_key is not null and e.logical_event_key is not null
              then max(e.native_item_id) filter (
                where e.event_subtype = 'message' and e.native_item_id is not null
                  and nr.native_type = 'response_item'
                  and nr.native_payload_type = 'message'
                  and ${nativePromptContentPredicate("e.content_excerpt")}
              ) over (
                partition by e.session_id, e.canonical_scope_key,
                             ${canonicalNormalizerSql()}, e.logical_event_key, e.event_kind
              )
              else null end keyed_native_item_id,
         case when e.canonical_scope_key is not null and e.logical_event_key is not null
              then bool_or(e.event_subtype = 'user_message') over (
                partition by e.session_id, e.canonical_scope_key,
                             ${canonicalNormalizerSql()}, e.logical_event_key, e.event_kind
              )
              else null end keyed_submitted
    from telemetry.events e
    join telemetry.sessions s
      on s.workspace_id = e.workspace_id and s.id = e.session_id
    join telemetry.native_records nr
      on nr.workspace_id = e.workspace_id and nr.id = e.source_record_id
    join telemetry.ingest_batches ib
      on ib.workspace_id = nr.workspace_id and ib.id = nr.batch_id
    join telemetry.people pe
      on pe.workspace_id = s.workspace_id and pe.id = s.person_id
    cross join p
   where e.workspace_id = p.workspace_id
     and e.normalizer_version = any(p.normalizer_versions)
     and e.event_kind = 'message'
     and e.message_origin = 'human' and e.message_role = 'user'
     and e.content_sha256 is not null and e.content_byte_size > 0
     and e.error_code is null and not e.is_replay and e.actor_role = 'primary'
     and pe.github_id is distinct from 'sherlock-smoke'
     and split_part(pe.email, '@', 2) = p.expected_email_domain
     and split_part(pe.email, '@', 3) = ''
     ${candidatePredicate}
     ${visibilityPredicate}
     and (
       coalesce(e.occurred_at, e.observed_at, e.server_received_at)
         >= p.start_at - interval '${UNKEYED_PROMPT_MATCH_SECONDS} seconds'
       and coalesce(e.occurred_at, e.observed_at, e.server_received_at)
         < p.end_at + interval '${UNKEYED_PROMPT_MATCH_SECONDS} seconds'
       or ${nativeItemTimestamp("e.native_item_id")}
         >= p.start_at - interval '${UNKEYED_PROMPT_MATCH_SECONDS} seconds'
       and ${nativeItemTimestamp("e.native_item_id")}
         < p.end_at + interval '${UNKEYED_PROMPT_MATCH_SECONDS} seconds'
     )
), canonical_prompt_candidates as materialized (
  select ranked.*
    from (
      select prompt_candidates.*,
             case when canonical_scope_key is not null and logical_event_key is not null
                  then row_number() over (
                    partition by session_id, canonical_scope_key,
                                 canonical_normalizer_version, logical_event_key, event_kind
                    order by source_priority desc, source_occurred_at asc nulls last, id
                  )
                  else 1 end semantic_rank
        from prompt_candidates
    ) ranked
   where semantic_rank = 1
), keyed_prompt_sources as materialized (
  select canonical_prompt_candidates.*,
         coalesce(
           'native:' || keyed_native_item_id,
           'logical:' || canonical_scope_key || ':' || canonical_normalizer_version || ':' ||
             logical_event_key || ':' || event_kind
         ) prompt_identity,
         (keyed_submitted or keyed_native_item_id is not null) has_submitted,
         coalesce(
           ${nativeItemTimestamp("keyed_native_item_id")},
           source_observed_at
         ) observed_at
    from canonical_prompt_candidates
   where canonical_scope_key is not null and logical_event_key is not null
), native_identity_candidates as materialized (
  select prompt_candidates.*,
         source_observed_at native_source_observed_at,
         coalesce(
           ${nativeItemTimestamp("native_item_id")},
           source_observed_at
         ) native_observed_at
    from prompt_candidates
   where event_subtype = 'message'
     and native_item_id is not null
     and source_native_type = 'response_item'
     and source_native_payload_type = 'message'
     and native_prompt_candidate
-- PostgreSQL has no row-count statistics for these materialized CTEs and otherwise
-- chooses quadratic nested loops. The materialize-then-filter full joins below keep
-- every original predicate while giving the planner bounded hash/merge paths; each
-- following CTE restores the original inner- or left-join semantics.
), prompt_representation_pairs as materialized (
  select duplicate.id suppressed_id, previous.id previous_id
    from canonical_prompt_candidates duplicate
    full join canonical_prompt_candidates previous
      on previous.session_id = duplicate.session_id
     and previous.event_kind = duplicate.event_kind
     and previous.event_subtype = duplicate.event_subtype
     and previous.content_sha256 = duplicate.content_sha256
     and previous.source_batch_id = duplicate.source_batch_id
     and previous.source_record_index = duplicate.source_record_index - 1
     and previous.source_end_offset = duplicate.source_start_offset
     and previous.canonical_scope_key is not distinct from duplicate.canonical_scope_key
     and duplicate.event_subtype = 'user_message'
     and previous.source_native_type = 'event_msg'
     and previous.source_native_payload_type = 'user_message'
     and duplicate.source_native_type = 'event_msg'
     and duplicate.source_native_payload_type = 'user_message'
     and previous.native_item_id is null
     and duplicate.native_item_id is null
     and previous.logical_event_key is null
     and duplicate.logical_event_key is null
     and previous.turn_id is null
     and duplicate.turn_id is null
     and abs(extract(epoch from (
           duplicate.source_observed_at - previous.source_observed_at
         ))) <= ${UNKEYED_PROMPT_REPRESENTATION_MILLISECONDS} / 1000.0
), prompt_representation_suppressed as materialized (
  select distinct suppressed_id
    from prompt_representation_pairs
   where suppressed_id is not null and previous_id is not null
), unkeyed_submitted_prompts as materialized (
  select canonical_prompt_candidates.*
    from canonical_prompt_candidates
    left join prompt_representation_suppressed
      on prompt_representation_suppressed.suppressed_id = canonical_prompt_candidates.id
   where (canonical_scope_key is null or logical_event_key is null)
     and event_subtype = 'user_message'
     and prompt_representation_suppressed.suppressed_id is null
), unkeyed_prompt_pair_rows as materialized (
  select submitted.id submitted_id, native.id native_event_id,
         native.native_item_id matched_native_item_id,
         native.native_observed_at matched_native_observed_at
    from unkeyed_submitted_prompts submitted
    full join native_identity_candidates native
      on native.session_id = submitted.session_id
     and native.content_sha256 = submitted.content_sha256
     and native.source_collector_key = submitted.source_collector_key
     and native.source_kind = submitted.source_kind
     and native.source_stream_key = submitted.source_stream_key
     and native.generation_key = submitted.generation_key
     and native.generation_seq = submitted.generation_seq
     and submitted.logical_event_key is null
     and submitted.turn_id is null
     and native.logical_event_key is null
     and native.turn_id is null
     and abs(extract(epoch from (
           native.native_source_observed_at - submitted.source_observed_at
         ))) <= ${UNKEYED_PROMPT_MATCH_SECONDS}
), unkeyed_prompt_pair_candidates as materialized (
  select submitted_id, native_event_id, matched_native_item_id,
         matched_native_observed_at
    from unkeyed_prompt_pair_rows
   where submitted_id is not null and native_event_id is not null
), unkeyed_prompt_pair_degrees as materialized (
  select unkeyed_prompt_pair_candidates.*,
         count(*) over (partition by submitted_id) submitted_degree,
         count(*) over (partition by native_event_id) native_degree
    from unkeyed_prompt_pair_candidates
), unkeyed_prompt_pairs as materialized (
  select submitted_id, matched_native_item_id, matched_native_observed_at
    from unkeyed_prompt_pair_degrees
   where submitted_degree = 1 and native_degree = 1
), unkeyed_prompt_source_rows as materialized (
  select submitted.*,
         coalesce(
           'native:' || submitted.native_item_id,
           'native:' || paired.matched_native_item_id,
           'event:' || submitted.id::text
         ) prompt_identity,
         true has_submitted,
         coalesce(
           ${nativeItemTimestamp("submitted.native_item_id")},
           paired.matched_native_observed_at,
           submitted.source_observed_at
         ) observed_at
    from unkeyed_submitted_prompts submitted
    full join unkeyed_prompt_pairs paired on paired.submitted_id = submitted.id
), unkeyed_prompt_sources as materialized (
  select *
    from unkeyed_prompt_source_rows
   where id is not null
), native_prompt_sources as materialized (
  select canonical_prompt_candidates.*,
         'native:' || native_item_id prompt_identity,
         true has_submitted,
         coalesce(
           ${nativeItemTimestamp("native_item_id")},
           source_observed_at
         ) observed_at
    from canonical_prompt_candidates
   where (canonical_scope_key is null or logical_event_key is null)
     and event_subtype = 'message'
     and native_item_id is not null
     and source_native_type = 'response_item'
     and source_native_payload_type = 'message'
     and native_prompt_candidate
), prompt_identities as materialized (
  select * from keyed_prompt_sources
  union all
  select * from unkeyed_prompt_sources
  union all
  select * from native_prompt_sources
), prompts as materialized (
  select ranked.*
    from (
      select prompt_identities.*,
             row_number() over (
               partition by person_id, prompt_identity
               order by observed_at asc, source_observed_at asc, id
             ) canonical_rank
        from prompt_identities
       where has_submitted
    ) ranked
   where canonical_rank = 1
     and observed_at >= (select start_at from p)
     and observed_at < (select end_at from p)
     and not ${isAutomatedSql("ranked")}
 )`;
}

function flameSql() {
  return `
with p as materialized (
  select $1::uuid workspace_id, $2::timestamptz start_at,
         $3::timestamptz end_at, $4::text[] normalizer_versions,
         $5::timestamptz read_at, $6::text expected_email_domain
), roster as materialized (
  select pe.id person_id,
         coalesce(nullif(btrim(pe.display_name), ''), pe.identity_key) display_name
   from telemetry.people pe cross join p
   where pe.workspace_id = p.workspace_id
     and pe.github_id is distinct from 'sherlock-smoke'
     and split_part(pe.email, '@', 2) = p.expected_email_domain
     and split_part(pe.email, '@', 3) = ''
     and ${presentInWindowSql("pe", "p.start_at")}
), ${automatedClassificationCte({ end: "greatest(p.end_at, p.read_at)" })}, buckets as materialized (
  select generate_series(p.start_at, p.end_at - interval '10 minutes',
                         interval '10 minutes') bucket_start
    from p
), ${activityCte({ joins: "join roster r on r.person_id = s.person_id" })}, bucket_activity as materialized (
  select a.person_id,
         date_bin(interval '10 minutes', a.observed_at, p.start_at) bucket_start,
         count(distinct a.session_id) filter (where a.actor_role = 'primary')::bigint agent,
         count(distinct a.session_id) filter (where a.actor_role = 'worker')::bigint subagent,
         count(distinct a.session_id) filter (where a.actor_role = 'unknown')::bigint other,
         count(distinct a.session_id) filter (where a.is_automated_run)::bigint automated_runs
    from activity_events a cross join p
   where a.observed_at < p.end_at
   group by a.person_id, bucket_start
), day_activity as materialized (
  select r.person_id,
         count(distinct a.session_id) filter (
           where a.actor_role = 'primary' and a.observed_at < p.end_at
         )::bigint day_agent,
         count(distinct a.session_id) filter (
           where a.actor_role = 'worker' and a.observed_at < p.end_at
         )::bigint day_subagent,
         count(distinct a.session_id) filter (
           where a.actor_role = 'unknown' and a.observed_at < p.end_at
         )::bigint day_other,
         count(distinct a.session_id) filter (where a.is_automated_run and a.observed_at < p.end_at)::bigint day_automated_runs
    from roster r left join activity_events a using (person_id)
    cross join p
   group by r.person_id
), recent_activity as materialized (
  select r.person_id, max(a.observed_at) latest_activity
    from roster r
    left join activity_events a using (person_id)
   group by r.person_id
), ${promptsCte({
  candidatePredicate: "and s.person_id in (select person_id from roster)",
})}, prompt_counts as materialized (
  select prompts.person_id,
         date_bin(interval '10 minutes', prompts.observed_at, p.start_at) bucket_start,
         count(*)::bigint prompts
    from prompts cross join p
   group by prompts.person_id, bucket_start
), latest_observation as materialized (
  select greatest(
           (select max(observed_at) from activity_events),
           (select max(observed_at) from prompts)
         ) latest
)
select r.person_id::text person_id, r.display_name, b.bucket_start,
       coalesce(ba.agent, 0)::bigint agent,
       coalesce(ba.subagent, 0)::bigint subagent,
       coalesce(ba.other, 0)::bigint other,
       coalesce(pc.prompts, 0)::bigint prompts,
       d.day_agent, d.day_subagent, d.day_other, d.day_automated_runs,
       coalesce(ba.automated_runs, 0)::bigint automated_runs, l.latest,
       ra.latest_activity
  from roster r cross join buckets b
  join day_activity d using (person_id)
  join recent_activity ra using (person_id)
  cross join latest_observation l
  left join bucket_activity ba
    on ba.person_id = r.person_id and ba.bucket_start = b.bucket_start
  left join prompt_counts pc
    on pc.person_id = r.person_id and pc.bucket_start = b.bucket_start
 order by lower(r.display_name), r.person_id, b.bucket_start
`;
}

export const FLAME_SQL = flameSql();

function relevantActivitySessionsCte() {
  return `
relevant_activity_sessions as materialized (
  select distinct e.session_id
    from telemetry.events e
    join telemetry.sessions s
      on s.workspace_id = e.workspace_id and s.id = e.session_id
   where e.workspace_id = $1::uuid
     and e.normalizer_version = any($4::text[])
     and s.person_id = $7::uuid
     and not e.is_replay
     and e.actor_role <> 'automation'
     and e.event_kind in (
       'message', 'reasoning', 'tool_call', 'tool_result', 'agent_spawn',
       'agent_message', 'lifecycle', 'error'
     )
     and (
       e.event_kind <> 'message'
       or e.native_item_id is not null
       or e.event_subtype = 'user_message'
     )
     and (
       e.event_kind <> 'lifecycle'
       or e.event_subtype in ('task_started', 'task_complete', 'turn_started', 'turn_complete')
     )
     and pg_visible_in_snapshot(e.xmin::text::xid8, $6::pg_snapshot)
     and (
       e.actor_role <> 'unknown'
       or pg_visible_in_snapshot(s.xmin::text::xid8, $6::pg_snapshot)
     )
     and coalesce(
       ${nativeItemTimestamp("e.native_item_id")},
       coalesce(e.occurred_at, e.observed_at, e.server_received_at)
     ) >= greatest(
       $2::timestamptz,
       $8::timestamptz - interval '${ACTIVITY_REPRESENTATION_NEIGHBORHOOD_SECONDS} seconds'
     )
     and coalesce(
       ${nativeItemTimestamp("e.native_item_id")},
       coalesce(e.occurred_at, e.observed_at, e.server_received_at)
     ) >= date_trunc('milliseconds', s.started_at)
     and coalesce(
       ${nativeItemTimestamp("e.native_item_id")},
       coalesce(e.occurred_at, e.observed_at, e.server_received_at)
     ) < least(
       $5::timestamptz,
       $9::timestamptz + interval '${ACTIVITY_REPRESENTATION_NEIGHBORHOOD_SECONDS} seconds'
     )
)`;
}

// Canonical ranking must see the full snapshot window. Mutual-unique representation
// matching also needs each direct match's alternative partners, so enrichment keeps two
// hops of the largest pairing tolerance around the selected frame. This preserves degree
// semantics without materializing a person's full day of native source metadata.
const DETAIL_EVENT_COLUMNS = `,
         e.id, e.event_kind, e.event_subtype,
         e.actor_role stored_actor_role,
         e.canonical_scope_key, e.logical_event_key, e.turn_id,
         e.message_role, e.message_origin,
         e.native_item_id source_native_item_id,
         e.content_sha256,
         nr.batch_id source_batch_id, nr.record_index source_record_index,
         nr.source_start_offset, nr.source_end_offset,
         nr.native_type source_native_type,
         nr.native_payload_type source_native_payload_type,
         ib.collector_key source_collector_key,
         ib.source_kind, ib.source_stream_key,
         ib.generation_key, ib.generation_seq,
         ib.start_offset source_batch_start_offset,
         ib.end_offset source_batch_end_offset,
         ib.record_count source_batch_record_count,
         e.content_byte_size, e.content_excerpt`;

function detailActivityCte(candidatePredicate = "") {
  return `
activity_candidates as materialized (
  select s.person_id, e.id, e.session_id,
         s.started_at session_started_at,
         case when e.actor_role = 'unknown' and s.parent_session_id is not null
              then 'worker' else e.actor_role end actor_role,
         e.event_kind, e.event_subtype,
         coalesce(
           ${nativeItemTimestamp("e.native_item_id")},
           coalesce(e.occurred_at, e.observed_at, e.server_received_at)
         ) observed_at,
         case when e.canonical_scope_key is not null and e.logical_event_key is not null
              then row_number() over (
                partition by e.session_id, e.canonical_scope_key,
                             ${canonicalNormalizerSql()}, e.logical_event_key, e.event_kind
                order by e.source_priority desc, e.occurred_at asc nulls last, e.id
              )
              else 1 end canonical_rank
    from telemetry.events e
    join telemetry.sessions s
      on s.workspace_id = e.workspace_id and s.id = e.session_id
    join telemetry.people pe
      on pe.workspace_id = s.workspace_id and pe.id = s.person_id
    cross join p
   where e.workspace_id = p.workspace_id
     and pe.github_id is distinct from 'sherlock-smoke'
     and split_part(pe.email, '@', 2) = p.expected_email_domain
     and split_part(pe.email, '@', 3) = ''
     and e.normalizer_version = any(p.normalizer_versions)
     and not e.is_replay
     and e.actor_role <> 'automation'
     ${candidatePredicate}
     and e.event_kind in (
       'message', 'reasoning', 'tool_call', 'tool_result', 'agent_spawn',
       'agent_message', 'lifecycle', 'error'
     )
     and (
       e.event_kind <> 'message'
       or e.native_item_id is not null
       or e.event_subtype = 'user_message'
     )
     and (
       e.event_kind <> 'lifecycle'
       or e.event_subtype in ('task_started', 'task_complete', 'turn_started', 'turn_complete')
     )
     and pg_visible_in_snapshot(e.xmin::text::xid8, p.snapshot)
     and (
       e.actor_role <> 'unknown'
       or pg_visible_in_snapshot(s.xmin::text::xid8, p.snapshot)
     )
     and coalesce(
       ${nativeItemTimestamp("e.native_item_id")},
       coalesce(e.occurred_at, e.observed_at, e.server_received_at)
     ) >= p.start_at
     and coalesce(
       ${nativeItemTimestamp("e.native_item_id")},
       coalesce(e.occurred_at, e.observed_at, e.server_received_at)
     ) < p.read_at
), activity_event_ids as materialized (
  select activity_candidates.person_id, activity_candidates.id,
         activity_candidates.session_id, activity_candidates.actor_role,
         activity_candidates.observed_at
    from activity_candidates cross join p
   where canonical_rank = 1
     and actor_role <> 'guardian'
     and observed_at >= date_trunc('milliseconds', session_started_at)
     and observed_at >= p.bucket_start - interval '${ACTIVITY_REPRESENTATION_NEIGHBORHOOD_SECONDS} seconds'
     and observed_at < p.bucket_end + interval '${ACTIVITY_REPRESENTATION_NEIGHBORHOOD_SECONDS} seconds'
), activity_events as materialized (
  select ids.person_id, ids.session_id, ids.actor_role,
         ids.observed_at${DETAIL_EVENT_COLUMNS},
         ${isAutomatedSql("ids")} is_automated_run
    from activity_event_ids ids
    join telemetry.events e on e.id = ids.id
    join telemetry.native_records nr
      on nr.workspace_id = e.workspace_id and nr.id = e.source_record_id
    join telemetry.ingest_batches ib
      on ib.workspace_id = nr.workspace_id and ib.id = nr.batch_id
)`;
}

function canonicalActivityEvidenceCte() {
  return `
conversation_sources as materialized (
  select *
    from activity_events
   where content_sha256 is not null
     and logical_event_key is null
     and turn_id is null
     and (
       message_role = 'assistant'
       or message_role = 'user'
       and message_origin in ('human', 'parent_agent')
     )
     and (
       event_kind = 'agent_message'
       and event_subtype = 'agent_message'
       and message_role = 'assistant'
       and source_native_type = 'event_msg'
       and source_native_payload_type = 'agent_message'
       or event_kind = 'message'
       and event_subtype in ('message', 'user_message')
       and message_role in ('assistant', 'user')
       and source_native_type in ('event_msg', 'response_item')
       and source_native_payload_type in ('message', 'user_message')
       or event_kind = 'message'
       and event_subtype in ('message', 'user_message')
       and message_role in ('assistant', 'user')
       and source_kind = 'transcript'
       and source_native_type in ('assistant', 'user')
       and source_native_payload_type is null
     )
), cross_format_pair_candidates as materialized (
  select legacy.id legacy_id, structured.id structured_id,
         legacy.id suppressed_id
    from conversation_sources legacy
    join conversation_sources structured
      on structured.person_id = legacy.person_id
     and structured.session_id = legacy.session_id
     and structured.actor_role = legacy.actor_role
     and structured.stored_actor_role = legacy.stored_actor_role
     and structured.content_sha256 = legacy.content_sha256
     and structured.canonical_scope_key is not distinct from legacy.canonical_scope_key
     and structured.source_collector_key = legacy.source_collector_key
     and structured.source_kind = legacy.source_kind
     and structured.source_stream_key = legacy.source_stream_key
     and structured.generation_key = legacy.generation_key
     and structured.generation_seq = legacy.generation_seq
   where legacy.event_kind = 'agent_message'
     and legacy.event_subtype = 'agent_message'
     and legacy.message_role = 'assistant'
     and legacy.source_native_type = 'event_msg'
     and legacy.source_native_payload_type = 'agent_message'
     and legacy.source_native_item_id is null
     and structured.event_kind = 'message'
     and structured.event_subtype = 'message'
     and structured.message_role = 'assistant'
     and structured.source_native_type = 'response_item'
     and structured.source_native_payload_type = 'message'
     and abs(extract(epoch from (structured.observed_at - legacy.observed_at)))
       <= ${ASSISTANT_REPRESENTATION_MATCH_SECONDS}
  union all
  select submitted.id legacy_id, structured.id structured_id,
         structured.id suppressed_id
    from conversation_sources submitted
    join conversation_sources structured
      on structured.person_id = submitted.person_id
     and structured.session_id = submitted.session_id
     and structured.actor_role = submitted.actor_role
     and structured.stored_actor_role = submitted.stored_actor_role
     and structured.content_sha256 = submitted.content_sha256
     and structured.canonical_scope_key is not distinct from submitted.canonical_scope_key
     and structured.source_collector_key = submitted.source_collector_key
     and structured.source_kind = submitted.source_kind
     and structured.source_stream_key = submitted.source_stream_key
     and structured.generation_key = submitted.generation_key
     and structured.generation_seq = submitted.generation_seq
   where submitted.event_kind = 'message'
     and submitted.event_subtype = 'user_message'
     and submitted.message_role = 'user'
     and submitted.source_native_type = 'event_msg'
     and submitted.source_native_payload_type = 'user_message'
     and submitted.source_native_item_id is null
     and structured.event_kind = 'message'
     and structured.event_subtype = 'message'
     and structured.message_role = 'user'
     and structured.source_native_type = 'response_item'
     and structured.source_native_payload_type = 'message'
     and abs(extract(epoch from (structured.observed_at - submitted.observed_at)))
       <= ${UNKEYED_PROMPT_MATCH_SECONDS}
), cross_format_pair_degrees as materialized (
  select cross_format_pair_candidates.*,
         count(*) over (partition by legacy_id) legacy_degree,
         count(*) over (partition by structured_id) structured_degree
    from cross_format_pair_candidates
), repeated_user_suppressed as materialized (
  select distinct later.id suppressed_id
    from conversation_sources earlier
    join conversation_sources later
      on later.person_id = earlier.person_id
     and later.session_id = earlier.session_id
     and later.actor_role = earlier.actor_role
     and later.stored_actor_role = earlier.stored_actor_role
     and later.content_sha256 = earlier.content_sha256
     and later.canonical_scope_key is not distinct from earlier.canonical_scope_key
     and later.source_batch_id = earlier.source_batch_id
     and later.source_record_index = earlier.source_record_index + 1
     and later.source_start_offset = earlier.source_end_offset
   where earlier.event_kind = 'message'
     and earlier.event_subtype = 'user_message'
     and earlier.message_role = 'user'
     and earlier.source_native_type = 'event_msg'
     and earlier.source_native_payload_type = 'user_message'
     and earlier.source_native_item_id is null
     and later.event_kind = 'message'
     and later.event_subtype = 'user_message'
     and later.message_role = 'user'
     and later.source_native_type = 'event_msg'
     and later.source_native_payload_type = 'user_message'
     and later.source_native_item_id is null
     and abs(extract(epoch from (later.observed_at - earlier.observed_at)))
       <= ${UNKEYED_PROMPT_REPRESENTATION_MILLISECONDS} / 1000.0
), representation_suppressed as materialized (
  select suppressed_id
    from cross_format_pair_degrees
   where legacy_degree = 1 and structured_degree = 1
  union
  select suppressed_id from repeated_user_suppressed
), canonical_activity_events as materialized (
  select activity_events.*
    from activity_events
    left join representation_suppressed
      on representation_suppressed.suppressed_id = activity_events.id
   where representation_suppressed.suppressed_id is null
)`;
}

export const INTERVAL_WORK_SQL = `
with p as materialized (
  select $1::uuid workspace_id, $2::timestamptz start_at,
         $3::timestamptz end_at, $4::text[] normalizer_versions,
         $5::timestamptz read_at, $6::pg_snapshot snapshot,
         $7::uuid person_id, $8::timestamptz bucket_start,
         $9::timestamptz bucket_end, $10::text expected_email_domain
), ${automatedClassificationCte({ snapshotVisible: true })}, ${relevantActivitySessionsCte()}, ${detailActivityCte(`and s.person_id = p.person_id
     and e.session_id in (select session_id from relevant_activity_sessions)`)}, ${canonicalActivityEvidenceCte()}, bucket_events as materialized (
  select candidate.*,
         case when actor_role = 'primary' then 'agent'
              when actor_role = 'worker' then 'subagent'
              else 'unclassified' end semantic_role
    from canonical_activity_events candidate cross join p
   where candidate.person_id = p.person_id
     and candidate.observed_at >= p.bucket_start
     and candidate.observed_at < p.bucket_end
), grouped as (
  select session_id, semantic_role,
         min(observed_at) first_at, max(observed_at) last_at,
         count(*)::bigint event_count, bool_or(is_automated_run) is_automated_run,
         (array_agg(content_excerpt order by observed_at, id) filter (
           where event_kind = 'message' and message_role = 'user'
             and (
               event_subtype = 'user_message'
               and message_origin in ('human', 'parent_agent')
               or event_subtype = 'message' and message_origin = 'human'
             )
             and ${dashboardSummaryContentPredicate("content_excerpt")}
         ))[1] summary
    from bucket_events
   group by session_id, semantic_role
)
select session_id::text session_id, semantic_role, first_at, last_at,
       event_count, summary, is_automated_run
  from grouped
 order by first_at, session_id, semantic_role
 limit $11
`;

export const INTERVAL_PROMPTS_SQL = `
with p as materialized (
  select $1::uuid workspace_id, $2::timestamptz start_at,
         $3::timestamptz end_at, $4::text[] normalizer_versions,
         $5::timestamptz read_at, $6::pg_snapshot snapshot,
         $7::uuid person_id, $8::timestamptz bucket_start,
         $9::timestamptz bucket_end, $10::text expected_email_domain
), ${automatedClassificationCte({ snapshotVisible: true })}, ${promptsCte({
  candidatePredicate: "and s.person_id = p.person_id",
  contentColumns: ", e.content_byte_size, e.content_excerpt",
  visibilityPredicate: "and pg_visible_in_snapshot(e.xmin::text::xid8, p.snapshot)",
})}
select prompt_identity, session_id::text session_id, observed_at,
       content_byte_size, content_excerpt,
       count(*) over ()::bigint eligible_prompt_count
  from prompts cross join p
 where prompts.person_id = p.person_id
   and prompts.observed_at >= p.bucket_start
   and prompts.observed_at < p.bucket_end
 order by prompts.observed_at, prompt_identity
 limit $11
`;

export const INTERVAL_PULL_REQUESTS_SQL = `
with p as materialized (
  select $1::uuid workspace_id, $2::pg_snapshot snapshot,
         $3::timestamptz snapshot_read, $4::uuid[] session_ids
), facts as (
  select scm.session_id, scm.repository_full_name, scm.observed_at,
         scm.server_received_at,
         lookup.outcome, lookup.pull_request_number,
         lookup.pull_request_terminal_at, lookup.created_at
    from telemetry.session_scm scm cross join p
    left join lateral (
      select result.outcome, result.pull_request_number,
             result.pull_request_terminal_at, result.created_at
        from github.commit_pr_lookups result
       where result.workspace_id = scm.workspace_id
         and result.repository_full_name = scm.repository_full_name
         and result.commit_sha = scm.commit_sha
         and result.source_version = 'sherlock.github-associated-pulls.v1'
         and pg_visible_in_snapshot(result.xmin::text::xid8, p.snapshot)
       order by result.id desc
       limit 1
    ) lookup on true
   where scm.workspace_id = p.workspace_id
     and scm.session_id = any(p.session_ids)
     and scm.source_version = 'sherlock.github-scm.v1'
     and pg_visible_in_snapshot(scm.xmin::text::xid8, p.snapshot)
)
select session_id::text, min(repository_full_name) repository_full_name,
       min(pull_request_number) pull_request_number
  from facts cross join p
 group by session_id
having bool_and(coalesce(
    outcome = 'matched' and
    created_at between p.snapshot_read - case
      when pull_request_terminal_at is null then interval '15 minutes'
      else interval '6 hours 15 minutes'
    end and p.snapshot_read and
    observed_at <= coalesce(
      pull_request_terminal_at, 'infinity'::timestamptz
    ) and
    server_received_at <= coalesce(
      pull_request_terminal_at, 'infinity'::timestamptz
    ),
    false
  )) and count(distinct (repository_full_name, pull_request_number)) = 1
`;

export const WORK_DETAIL_SQL = `
with p as materialized (
  select $1::uuid workspace_id, $2::timestamptz start_at,
         $3::timestamptz end_at, $4::text[] normalizer_versions,
         $5::timestamptz read_at, $6::pg_snapshot snapshot,
         $7::uuid person_id, $8::timestamptz bucket_start,
         $9::timestamptz bucket_end, $10::uuid session_id,
         $11::text semantic_role, $12::bigint cursor_at_microseconds,
         $13::bigint cursor_id, $14::text expected_email_domain
), ${automatedClassificationCte({ snapshotVisible: true })}, ${detailActivityCte(`and s.person_id = p.person_id
     and e.session_id = p.session_id`)}, ${canonicalActivityEvidenceCte()}, bucket_events as materialized (
  select candidate.*,
         case when actor_role = 'primary' then 'agent'
              when actor_role = 'worker' then 'subagent'
              else 'unclassified' end semantic_role
    from canonical_activity_events candidate cross join p
   where candidate.person_id = p.person_id
     and candidate.session_id = p.session_id
     and candidate.observed_at >= p.bucket_start
     and candidate.observed_at < p.bucket_end
), header as (
  select bucket_events.session_id, bucket_events.semantic_role,
         min(bucket_events.observed_at) first_at, max(bucket_events.observed_at) last_at,
         count(*)::bigint event_count, bool_or(is_automated_run) is_automated_run,
         (array_agg(bucket_events.content_excerpt order by bucket_events.observed_at, bucket_events.id) filter (
           where bucket_events.event_kind = 'message'
             and bucket_events.message_role = 'user'
             and (
               bucket_events.event_subtype = 'user_message'
               and bucket_events.message_origin in ('human', 'parent_agent')
               or bucket_events.event_subtype = 'message'
               and bucket_events.message_origin = 'human'
             )
             and bucket_events.content_excerpt is not null
         ))[1] summary
    from bucket_events cross join p
   where bucket_events.semantic_role = p.semantic_role
   group by bucket_events.session_id, bucket_events.semantic_role
), selected as (
  select bucket_events.*,
         (extract(epoch from bucket_events.observed_at) * 1000000)::bigint observed_at_microseconds
   from bucket_events cross join p
   where bucket_events.semantic_role = p.semantic_role
     and bucket_events.event_kind in ('message', 'agent_message')
     and (
       bucket_events.message_role = 'assistant'
       or bucket_events.message_role = 'user'
       and bucket_events.message_origin in ('human', 'parent_agent')
     )
     and (
       (extract(epoch from bucket_events.observed_at) * 1000000)::bigint,
       bucket_events.id
     ) > (p.cursor_at_microseconds, p.cursor_id)
   order by bucket_events.observed_at, bucket_events.id
   limit $15
)
select header.session_id::text session_id, header.semantic_role,
       header.first_at, header.last_at, header.event_count, header.summary, header.is_automated_run,
       selected.id::text id, selected.observed_at,
       selected.observed_at_microseconds, selected.message_role,
       selected.content_byte_size, selected.content_excerpt
  from header left join selected on true
 order by selected.observed_at nulls first, selected.id nulls first
`;

function projectedEvidenceCte({
  snapshotVisible = false,
  personScoped = false,
  sessionScoped = false,
  activityThroughReadAt = false,
  splitEvidenceWindows = false,
  includeSummaryCandidates = true,
  evidenceKind = null,
} = {}) {
  const visibility = snapshotVisible
    ? "and pg_visible_in_snapshot(revision.xmin::text::xid8, p.snapshot)"
    : "";
  const activityEnd = activityThroughReadAt ? "p.read_at" : "p.end_at";
  const candidatePersonJoin = personScoped
    ? `join telemetry.people evidence_person
      on evidence_person.workspace_id = revision.workspace_id
     and evidence_person.id = revision.person_id`
    : `join roster evidence_person
      on evidence_person.person_id = revision.person_id`;
  const candidateScope = `
     ${evidenceKind ? `and revision.evidence_kind = '${evidenceKind}'` : ""}
     ${personScoped ? "and revision.person_id = p.person_id" : ""}
     ${sessionScoped ? "and revision.session_id = p.session_id" : ""}
     ${personScoped ? `and evidence_person.github_id is distinct from 'sherlock-smoke'
     and split_part(evidence_person.email, '@', 2) = p.expected_email_domain
     and split_part(evidence_person.email, '@', 3) = ''` : ""}
     ${visibility}`;
  // A person-scoped anchor lookup must not filter by person inside the index
  // scan: the person-leading reader index has no anchor-time key, so the
  // planner would walk that person's whole projection history (COR-5727).
  // Read the short anchor window from the anchor-ordered index first, then
  // keep the requested person.
  const anchorWindowFirst = splitEvidenceWindows && personScoped &&
    evidenceKind !== "activity";
  const anchorWindow = anchorWindowFirst
    ? `
prompt_anchor_window as materialized (
  select revision.id, revision.workspace_id, revision.frame_version,
         revision.session_id, revision.person_id,
         revision.evidence_kind, revision.source_event_id,
         revision.anchor_observed_at, revision.observed_at,
         revision.actor_role, revision.prompt_identity,
         revision.is_tombstone, revision.is_summary_candidate,
         revision.event_kind, revision.message_role, revision.message_origin
    from analytics.frame_evidence_revisions revision cross join p
   where revision.workspace_id = p.workspace_id
     and revision.frame_version = p.frame_version
     and revision.evidence_kind = 'prompt'
     and revision.anchor_observed_at >= p.prompt_start
     and revision.anchor_observed_at < p.prompt_end
     ${sessionScoped ? "and revision.session_id = p.session_id" : ""}
     ${visibility}
), `
    : "";
  const anchorBranchSource = anchorWindowFirst
    ? "prompt_anchor_window revision"
    : "analytics.frame_evidence_revisions revision";
  const anchorBranchScope = anchorWindowFirst
    ? `
     and revision.person_id = p.person_id
     and evidence_person.github_id is distinct from 'sherlock-smoke'
     and split_part(evidence_person.email, '@', 2) = p.expected_email_domain
     and split_part(evidence_person.email, '@', 3) = ''`
    : candidateScope;
  const splitCandidates = splitEvidenceWindows
    ? `${anchorWindow}
frame_revision_candidates as materialized (
  select revision.id, revision.session_id, revision.person_id,
         revision.evidence_kind, revision.source_event_id,
         revision.anchor_observed_at, revision.observed_at,
         revision.actor_role, null::text prompt_identity,
         revision.is_tombstone${includeSummaryCandidates ? ", revision.is_summary_candidate" : ""}
         ${sessionScoped ? ", revision.event_kind, revision.message_role, revision.message_origin" : ""}
    from analytics.frame_evidence_revisions revision
    ${candidatePersonJoin}
    cross join p
   where revision.workspace_id = p.workspace_id
     and revision.frame_version = p.frame_version
     ${candidateScope}
     and revision.evidence_kind = 'activity'
     and revision.observed_at >= p.activity_start
     and revision.observed_at < p.activity_end
  union all
  select revision.id, revision.session_id, revision.person_id,
         revision.evidence_kind, revision.source_event_id,
         revision.anchor_observed_at, revision.observed_at,
         revision.actor_role, revision.prompt_identity,
         revision.is_tombstone${includeSummaryCandidates ? ", revision.is_summary_candidate" : ""}
         ${sessionScoped ? ", revision.event_kind, revision.message_role, revision.message_origin" : ""}
    from ${anchorBranchSource}
    ${candidatePersonJoin}
    cross join p
   where revision.workspace_id = p.workspace_id
     and revision.frame_version = p.frame_version
     ${anchorBranchScope}
     and revision.evidence_kind = 'prompt'
     and revision.anchor_observed_at >= p.prompt_start
     and revision.anchor_observed_at < p.prompt_end
  union all
  select revision.id, revision.session_id, revision.person_id,
         revision.evidence_kind, revision.source_event_id,
         revision.anchor_observed_at, revision.observed_at,
         revision.actor_role, revision.prompt_identity,
         revision.is_tombstone${includeSummaryCandidates ? ", revision.is_summary_candidate" : ""}
         ${sessionScoped ? ", revision.event_kind, revision.message_role, revision.message_origin" : ""}
    from analytics.frame_evidence_revisions revision
    ${candidatePersonJoin}
    cross join p
   where revision.workspace_id = p.workspace_id
     and revision.frame_version = p.frame_version
     ${candidateScope}
     and revision.evidence_kind = 'prompt'
     and revision.observed_at >= p.prompt_start
     and revision.observed_at < p.prompt_end
     and not coalesce(
       revision.anchor_observed_at >= p.prompt_start
       and revision.anchor_observed_at < p.prompt_end,
       false
     )
), `
    : "";
  const rankedSource = splitEvidenceWindows
    ? "frame_revision_candidates revision"
    : `analytics.frame_evidence_revisions revision
    join telemetry.people evidence_person
      on evidence_person.workspace_id = revision.workspace_id
     and evidence_person.id = revision.person_id
    cross join p`;
  const rankedPredicate = splitEvidenceWindows
    ? "true"
    : `revision.workspace_id = p.workspace_id
     and revision.frame_version = p.frame_version
     and evidence_person.github_id is distinct from 'sherlock-smoke'
     and split_part(evidence_person.email, '@', 2) = p.expected_email_domain
     and split_part(evidence_person.email, '@', 3) = ''
     ${personScoped ? "and revision.person_id = p.person_id" : ""}
     ${sessionScoped ? "and revision.session_id = p.session_id" : ""}
     and (
       revision.evidence_kind = 'activity'
       and revision.observed_at >= p.start_at - interval '${ACTIVITY_REPRESENTATION_NEIGHBORHOOD_SECONDS} seconds'
       and revision.observed_at < ${activityEnd} + interval '${ACTIVITY_REPRESENTATION_NEIGHBORHOOD_SECONDS} seconds'
       or revision.evidence_kind = 'prompt'
       and (
         revision.anchor_observed_at >= p.start_at - interval '${UNKEYED_PROMPT_MATCH_SECONDS} seconds'
         and revision.anchor_observed_at < p.end_at + interval '${UNKEYED_PROMPT_MATCH_SECONDS} seconds'
         or revision.observed_at >= p.start_at - interval '${UNKEYED_PROMPT_MATCH_SECONDS} seconds'
         and revision.observed_at < p.end_at + interval '${UNKEYED_PROMPT_MATCH_SECONDS} seconds'
       )
     )
     ${visibility}`;
  const rankedProjection = splitEvidenceWindows
    ? `select distinct on (revision.evidence_kind, revision.source_event_id)
             revision.*
         from ${rankedSource}
        where ${rankedPredicate}
        order by revision.evidence_kind, revision.source_event_id,
                 revision.id desc`
    : `select revision.*,
              row_number() over (
                partition by revision.evidence_kind, revision.source_event_id
                order by revision.id desc
              ) latest_rank
         from ${rankedSource}
        where ${rankedPredicate}`;
  const latestPredicate = splitEvidenceWindows
    ? "not is_tombstone"
    : "latest_rank = 1 and not is_tombstone";
  return `
${automatedClassificationCte({ snapshotVisible, end: activityEnd })},
${splitCandidates}ranked_frame_revisions as materialized (
  ${rankedProjection}
), latest_frame_evidence as materialized (
  select *
    from ranked_frame_revisions
   where ${latestPredicate}
), projected_activity as materialized (
  select latest_frame_evidence.*,
         ${isAutomatedSql("latest_frame_evidence")} is_automated_run
   from latest_frame_evidence cross join p
   where evidence_kind = 'activity'
     and actor_role <> 'guardian'
     and observed_at >= p.start_at and observed_at < ${activityEnd}
), projected_prompt_candidates as materialized (
  select latest_frame_evidence.*,
         row_number() over (
           partition by latest_frame_evidence.person_id,
                        latest_frame_evidence.prompt_identity
           order by latest_frame_evidence.observed_at,
                    latest_frame_evidence.anchor_observed_at,
                    latest_frame_evidence.source_event_id
         ) prompt_rank
    from latest_frame_evidence cross join p
   where evidence_kind = 'prompt'
     and prompt_identity is not null
     and not ${isAutomatedSql("latest_frame_evidence")}
     and observed_at >= p.start_at and observed_at < p.end_at
), projected_prompts as materialized (
  select * from projected_prompt_candidates where prompt_rank = 1
)`;
}

function projectionFlameSql({ includeOverviews }) {
  // Let the planner see the range bounds while choosing indexes under reader RLS.
  return `
with p as not materialized (
  select $1::uuid workspace_id, $2::timestamptz start_at,
         $3::timestamptz end_at, $4::text frame_version,
         $5::timestamptz read_at, null::uuid person_id,
         null::pg_snapshot snapshot, $6::text expected_email_domain,
         $2::timestamptz - interval '${ACTIVITY_REPRESENTATION_NEIGHBORHOOD_SECONDS} seconds' activity_start,
         $5::timestamptz + interval '${ACTIVITY_REPRESENTATION_NEIGHBORHOOD_SECONDS} seconds' activity_end,
         $2::timestamptz - interval '${UNKEYED_PROMPT_MATCH_SECONDS} seconds' prompt_start,
         $3::timestamptz + interval '${UNKEYED_PROMPT_MATCH_SECONDS} seconds' prompt_end
), roster as materialized (
  select pe.id person_id,
         coalesce(nullif(btrim(pe.display_name), ''), pe.identity_key) display_name
    from telemetry.people pe cross join p
   where pe.workspace_id = p.workspace_id
     and pe.github_id is distinct from 'sherlock-smoke'
     and split_part(pe.email, '@', 2) = p.expected_email_domain
     and split_part(pe.email, '@', 3) = ''
     and ${presentInWindowSql("pe", "p.start_at")}
), buckets as materialized (
  select generate_series(p.start_at, p.end_at - interval '10 minutes',
                         interval '10 minutes') bucket_start
    from p
), ${projectedEvidenceCte({
  activityThroughReadAt: true,
  splitEvidenceWindows: true,
  includeSummaryCandidates: includeOverviews,
})}${includeOverviews ? `, bucket_work as materialized (
  select evidence.person_id, evidence.session_id,
         date_bin(interval '10 minutes', evidence.observed_at, p.start_at) bucket_start,
         case when evidence.actor_role = 'primary' then 'agent'
              when evidence.actor_role = 'worker' then 'subagent'
              else 'unclassified' end semantic_role,
         min(evidence.observed_at) first_at, max(evidence.observed_at) last_at,
         min(evidence.id)::text frame_revision_id,
         count(*)::bigint event_count, bool_or(evidence.is_automated_run) is_automated_run
    from projected_activity evidence cross join p
   where evidence.observed_at < p.end_at
   group by evidence.person_id, evidence.session_id, bucket_start, semantic_role
), ranked_bucket_work as materialized (
  select bucket_work.*, row_number() over (
    partition by person_id, bucket_start order by first_at, session_id, semantic_role
  ) ordinal
    from bucket_work
), bucket_overviews as materialized (
  select person_id, bucket_start,
         jsonb_agg(jsonb_build_object(
           'session_id', session_id::text, 'semantic_role', semantic_role,
           'first_at', first_at, 'last_at', last_at, 'event_count', event_count,
           'is_automated_run', is_automated_run, 'frame_revision_id', frame_revision_id
         ) order by first_at, session_id, semantic_role) work_rows
    from ranked_bucket_work where ordinal <= ${INTERVAL_WORK_LIMIT + 1}
   group by person_id, bucket_start
), day_overview_summaries as materialized (
  select distinct on (evidence.person_id, evidence.session_id, semantic_role)
         evidence.person_id, evidence.session_id,
         case when evidence.actor_role = 'primary' then 'agent'
              when evidence.actor_role = 'worker' then 'subagent'
              else 'unclassified' end semantic_role,
         source.id::text summary_event_id, source.content_excerpt summary
    from projected_activity evidence cross join p
    join telemetry.events source
      on source.workspace_id = p.workspace_id and source.id = evidence.source_event_id
   where evidence.observed_at < p.end_at and evidence.is_summary_candidate
     and ${dashboardSummaryContentPredicate("source.content_excerpt")}
   order by evidence.person_id, evidence.session_id, semantic_role,
            evidence.observed_at, evidence.source_event_id
), person_overview_summaries as materialized (
  select person_id, jsonb_agg(jsonb_build_object(
    'session_id', session_id::text, 'semantic_role', semantic_role,
    'summary_event_id', summary_event_id, 'summary', summary
  ) order by session_id, semantic_role) day_summaries
    from day_overview_summaries group by person_id
)` : ""}, bucket_activity as materialized (
  select evidence.person_id,
         date_bin(interval '10 minutes', evidence.observed_at, p.start_at) bucket_start,
         count(distinct evidence.session_id) filter (where evidence.actor_role = 'primary')::bigint agent,
         count(distinct evidence.session_id) filter (where evidence.actor_role = 'worker')::bigint subagent,
         count(distinct evidence.session_id) filter (where evidence.actor_role = 'unknown')::bigint other,
         count(distinct evidence.session_id) filter (where evidence.is_automated_run)::bigint automated_runs
    from projected_activity evidence cross join p
   where evidence.observed_at < p.end_at
   group by evidence.person_id, bucket_start
), day_activity as materialized (
  select r.person_id,
         count(distinct evidence.session_id) filter (
           where evidence.actor_role = 'primary' and evidence.observed_at < p.end_at
         )::bigint day_agent,
         count(distinct evidence.session_id) filter (
           where evidence.actor_role = 'worker'
             and evidence.observed_at < p.end_at
         )::bigint day_subagent,
         count(distinct evidence.session_id) filter (
           where evidence.actor_role = 'unknown' and evidence.observed_at < p.end_at
         )::bigint day_other,
         count(distinct evidence.session_id) filter (
           where evidence.is_automated_run and evidence.observed_at < p.end_at
         )::bigint day_automated_runs
    from roster r left join projected_activity evidence using (person_id)
    cross join p
   group by r.person_id
), recent_activity as materialized (
  select r.person_id, max(evidence.observed_at) latest_activity
    from roster r left join projected_activity evidence using (person_id)
   group by r.person_id
), prompt_counts as materialized (
  select prompts.person_id,
         date_bin(interval '10 minutes', prompts.observed_at, p.start_at) bucket_start,
         count(*)::bigint prompts
    from projected_prompts prompts cross join p
   group by prompts.person_id, bucket_start
), latest_observation as materialized (
  select greatest(
           (select max(observed_at) from projected_activity),
           (select max(observed_at) from projected_prompts)
         ) latest
)
select r.person_id::text person_id, r.display_name, b.bucket_start,
       coalesce(ba.agent, 0)::bigint agent,
       coalesce(ba.subagent, 0)::bigint subagent,
       coalesce(ba.other, 0)::bigint other,
       coalesce(pc.prompts, 0)::bigint prompts,
       d.day_agent, d.day_subagent, d.day_other, d.day_automated_runs,
       coalesce(ba.automated_runs, 0)::bigint automated_runs, l.latest,
       ra.latest_activity${includeOverviews ? `,
       coalesce(bo.work_rows, '[]'::jsonb) work_rows,
       case when b.bucket_start = p.start_at then ps.day_summaries end day_summaries` : ""}
  from roster r cross join buckets b
  join day_activity d using (person_id)
  join recent_activity ra using (person_id)
  cross join p
  cross join latest_observation l
  left join bucket_activity ba
    on ba.person_id = r.person_id and ba.bucket_start = b.bucket_start${includeOverviews ? `
  left join bucket_overviews bo
    on bo.person_id = r.person_id and bo.bucket_start = b.bucket_start
  left join person_overview_summaries ps on ps.person_id = r.person_id` : ""}
  left join prompt_counts pc
    on pc.person_id = r.person_id and pc.bucket_start = b.bucket_start
 order by lower(r.display_name), r.person_id, b.bucket_start
`;
}

export const PROJECTION_FLAME_SQL = projectionFlameSql({ includeOverviews: true });
export const PROJECTION_FLAME_COUNTS_SQL = projectionFlameSql({ includeOverviews: false });

export const PROJECTION_INTERVAL_WORK_SQL = `
with p as materialized (
  select $1::uuid workspace_id, $2::text frame_version,
         $3::pg_snapshot snapshot, $4::uuid person_id,
         $5::timestamptz start_at, $6::timestamptz end_at,
         $5::timestamptz - interval '${ACTIVITY_REPRESENTATION_NEIGHBORHOOD_SECONDS} seconds' activity_start,
         $6::timestamptz + interval '${ACTIVITY_REPRESENTATION_NEIGHBORHOOD_SECONDS} seconds' activity_end,
         $5::timestamptz - interval '${UNKEYED_PROMPT_MATCH_SECONDS} seconds' prompt_start,
         $6::timestamptz + interval '${UNKEYED_PROMPT_MATCH_SECONDS} seconds' prompt_end,
         $7::timestamptz bucket_start, $8::timestamptz bucket_end,
         $9::text expected_email_domain
), ${projectedEvidenceCte({
  snapshotVisible: true,
  personScoped: true,
  splitEvidenceWindows: true,
  evidenceKind: "activity",
})}, bucket_events as materialized (
  select evidence.*,
         case when actor_role = 'primary' then 'agent'
              when actor_role = 'worker' then 'subagent'
              else 'unclassified' end semantic_role
    from projected_activity evidence cross join p
   where evidence.observed_at >= p.bucket_start
     and evidence.observed_at < p.bucket_end
), grouped as materialized (
  select session_id, semantic_role,
         min(observed_at) first_at, max(observed_at) last_at,
         count(*)::bigint event_count, bool_or(is_automated_run) is_automated_run
    from bucket_events
   group by session_id, semantic_role
   order by first_at, session_id, semantic_role
   limit $10
)
select grouped.session_id::text session_id, grouped.semantic_role,
       grouped.first_at, grouped.last_at, grouped.event_count, grouped.is_automated_run
  from grouped
 order by grouped.first_at, grouped.session_id, grouped.semantic_role
`;

// A work row's summary is the first human-readable summary candidate in that
// session across the whole snapshot day, not just the bar. Reading it here,
// for only the bar's sessions, keeps the bar's own scan to ten minutes.
// $7 is the bar's session ids; revisions keep their session across versions.
export const PROJECTION_INTERVAL_SUMMARIES_SQL = `
with p as materialized (
  select $1::uuid workspace_id, $2::text frame_version,
         $3::pg_snapshot snapshot, $4::uuid person_id,
         $5::timestamptz start_at, $6::timestamptz end_at,
         $5::timestamptz - interval '${ACTIVITY_REPRESENTATION_NEIGHBORHOOD_SECONDS} seconds' activity_start,
         $6::timestamptz + interval '${ACTIVITY_REPRESENTATION_NEIGHBORHOOD_SECONDS} seconds' activity_end,
         $8::text expected_email_domain
), latest_session_activity as materialized (
  select distinct on (revision.source_event_id)
         revision.session_id, revision.source_event_id, revision.observed_at,
         revision.actor_role, revision.is_summary_candidate, revision.is_tombstone
    from analytics.frame_evidence_revisions revision
    join telemetry.people evidence_person
      on evidence_person.workspace_id = revision.workspace_id
     and evidence_person.id = revision.person_id
    cross join p
   where revision.workspace_id = p.workspace_id
     and revision.frame_version = p.frame_version
     and revision.person_id = p.person_id
     and revision.session_id = any($7::uuid[])
     and revision.evidence_kind = 'activity'
     and revision.observed_at >= p.activity_start
     and revision.observed_at < p.activity_end
     and evidence_person.github_id is distinct from 'sherlock-smoke'
     and split_part(evidence_person.email, '@', 2) = p.expected_email_domain
     and split_part(evidence_person.email, '@', 3) = ''
     and pg_visible_in_snapshot(revision.xmin::text::xid8, p.snapshot)
   order by revision.source_event_id, revision.id desc
), session_summary_candidates as materialized (
  select latest.session_id,
         case when latest.actor_role = 'primary' then 'agent'
              when latest.actor_role = 'worker' then 'subagent'
              else 'unclassified' end semantic_role,
         latest.source_event_id, latest.observed_at
    from latest_session_activity latest cross join p
   where latest.is_summary_candidate
     and not latest.is_tombstone
     and latest.actor_role <> 'guardian'
     and latest.observed_at >= p.start_at
     and latest.observed_at < p.end_at
)
select candidate.session_id::text session_id, candidate.semantic_role,
       (array_agg(source.content_excerpt order by candidate.observed_at,
                  candidate.source_event_id) filter (
         where ${dashboardSummaryContentPredicate("source.content_excerpt")}
       ))[1] summary
  from session_summary_candidates candidate
  join telemetry.events source
    on source.workspace_id = $1 and source.id = candidate.source_event_id
 group by candidate.session_id, candidate.semantic_role
`;

export const PROJECTION_INTERVAL_PROMPTS_SQL = `
with p as materialized (
  select $1::uuid workspace_id, $2::text frame_version,
         $3::pg_snapshot snapshot, $4::uuid person_id,
         $5::timestamptz start_at, $6::timestamptz end_at,
         $5::timestamptz - interval '${ACTIVITY_REPRESENTATION_NEIGHBORHOOD_SECONDS} seconds' activity_start,
         $6::timestamptz + interval '${ACTIVITY_REPRESENTATION_NEIGHBORHOOD_SECONDS} seconds' activity_end,
         $5::timestamptz - interval '${UNKEYED_PROMPT_MATCH_SECONDS} seconds' prompt_start,
         $6::timestamptz + interval '${UNKEYED_PROMPT_MATCH_SECONDS} seconds' prompt_end,
         $7::timestamptz bucket_start, $8::timestamptz bucket_end,
         $9::text expected_email_domain
), ${projectedEvidenceCte({
  snapshotVisible: true,
  personScoped: true,
  splitEvidenceWindows: true,
  evidenceKind: "prompt",
})}, selected as materialized (
  select projected_prompts.*,
         count(*) over ()::bigint eligible_prompt_count
    from projected_prompts cross join p
   where projected_prompts.observed_at >= p.bucket_start
     and projected_prompts.observed_at < p.bucket_end
   order by observed_at, prompt_identity
   limit $10
)
select selected.prompt_identity, selected.session_id::text session_id,
       selected.observed_at, source.content_byte_size, source.content_excerpt,
       selected.eligible_prompt_count
  from selected
  join telemetry.events source
    on source.workspace_id = $1 and source.id = selected.source_event_id
 order by selected.observed_at, selected.prompt_identity
`;

export const PROJECTION_WORK_DETAIL_SQL = `
with p as materialized (
  select $1::uuid workspace_id, $2::text frame_version,
         $3::pg_snapshot snapshot, $4::uuid person_id,
         $5::timestamptz start_at, $6::timestamptz end_at,
         $5::timestamptz - interval '${ACTIVITY_REPRESENTATION_NEIGHBORHOOD_SECONDS} seconds' activity_start,
         $6::timestamptz + interval '${ACTIVITY_REPRESENTATION_NEIGHBORHOOD_SECONDS} seconds' activity_end,
         $5::timestamptz - interval '${UNKEYED_PROMPT_MATCH_SECONDS} seconds' prompt_start,
         $6::timestamptz + interval '${UNKEYED_PROMPT_MATCH_SECONDS} seconds' prompt_end,
         $7::uuid session_id, $8::text semantic_role,
         $9::bigint cursor_at_microseconds, $10::bigint cursor_id,
         $11::text expected_email_domain
), ${projectedEvidenceCte({
  snapshotVisible: true,
  personScoped: true,
  splitEvidenceWindows: true,
  evidenceKind: "activity",
  // Session identity is stable across revisions and matches the reader index.
  // Actor role is revisioned, so role filtering must remain after latest-rank selection.
  sessionScoped: true,
})}, bucket_events as materialized (
  select evidence.*,
         case when actor_role = 'primary' then 'agent'
              when actor_role = 'worker' then 'subagent'
              else 'unclassified' end semantic_role
    from projected_activity evidence
), header as materialized (
  select bucket_events.session_id, bucket_events.semantic_role,
         min(bucket_events.observed_at) first_at,
         max(bucket_events.observed_at) last_at,
         count(*)::bigint event_count, bool_or(is_automated_run) is_automated_run,
         (array_agg(bucket_events.source_event_id order by bucket_events.observed_at,
                    bucket_events.source_event_id)
           filter (where bucket_events.is_summary_candidate)
         )[1] summary_event_id
    from bucket_events cross join p
   where bucket_events.session_id = p.session_id
     and bucket_events.semantic_role = p.semantic_role
   group by bucket_events.session_id, bucket_events.semantic_role
), selected as materialized (
  select bucket_events.*,
         (extract(epoch from bucket_events.observed_at) * 1000000)::bigint
           observed_at_microseconds
    from bucket_events cross join p
   where bucket_events.session_id = p.session_id
     and bucket_events.semantic_role = p.semantic_role
     and bucket_events.event_kind in ('message', 'agent_message')
     and (
       bucket_events.message_role = 'assistant'
       or bucket_events.message_role = 'user'
          and bucket_events.message_origin in ('human', 'parent_agent')
     )
     and (
       (extract(epoch from bucket_events.observed_at) * 1000000)::bigint,
       bucket_events.source_event_id
     ) > (p.cursor_at_microseconds, p.cursor_id)
   order by bucket_events.observed_at, bucket_events.source_event_id
   limit $12
)
select header.session_id::text session_id, header.semantic_role,
       header.first_at, header.last_at, header.event_count, header.is_automated_run,
       summary.content_excerpt summary,
       selected.source_event_id::text id, selected.observed_at,
       selected.observed_at_microseconds, selected.message_role,
       source.content_byte_size, source.content_excerpt
  from header
  left join telemetry.events summary
    on summary.workspace_id = $1 and summary.id = header.summary_event_id
  left join selected on true
  left join telemetry.events source
    on source.workspace_id = $1 and source.id = selected.source_event_id
 order by selected.observed_at nulls first, selected.source_event_id nulls first
`;

export class FlameSourceError extends Error {
  constructor(code, options) {
    super(code, options);
    this.name = "FlameSourceError";
    this.code = code;
  }
}

function asDate(value) {
  const result = value instanceof Date ? value : new Date(String(value));
  if (!Number.isFinite(result.getTime())) {
    throw new FlameSourceError("flame_database_result_invalid");
  }
  return result;
}

function count(value) {
  if (typeof value === "boolean") {
    throw new FlameSourceError("flame_database_result_invalid");
  }
  const result = Number(value);
  if (!Number.isSafeInteger(result) || result < 0) {
    throw new FlameSourceError("flame_database_result_invalid");
  }
  return result;
}

function parsePgSnapshot(value) {
  if (typeof value !== "string" || value.length > MAX_SNAPSHOT_TOKEN_LENGTH ||
      !PG_SNAPSHOT_PATTERN.test(value)) {
    throw new FlameSourceError("flame_snapshot_invalid");
  }
  const [xminValue, xmaxValue, xipValue] = value.split(":");
  const xmin = BigInt(xminValue);
  const xmax = BigInt(xmaxValue);
  const xips = xipValue ? xipValue.split(",").map((item) => BigInt(item)) : [];
  if (xmin > xmax || xips.some((xid) => xid < xmin || xid >= xmax)) {
    throw new FlameSourceError("flame_snapshot_invalid");
  }
  return value;
}

function encodeVersionedSnapshotToken(version, values) {
  const body = Buffer.from(JSON.stringify(values), "utf8").toString("base64url");
  const token = `${version}.${body}`;
  if (token.length > MAX_SNAPSHOT_TOKEN_LENGTH) {
    throw new FlameSourceError("flame_snapshot_too_large");
  }
  return token;
}

export function encodeSnapshotToken({ snapshot, read }) {
  const readAt = asDate(read).toISOString();
  const pgSnapshot = parsePgSnapshot(snapshot);
  return encodeVersionedSnapshotToken(
    RAW_SNAPSHOT_TOKEN_VERSION,
    [pgSnapshot, readAt],
  );
}

export function encodeProjectionSnapshotToken({ snapshot, read, frameVersion }) {
  if (![FRAME_VERSION, PREVIOUS_FRAME_VERSION, COMPATIBLE_WORK_FRAME_VERSION].includes(frameVersion)) {
    throw new FlameSourceError("flame_snapshot_invalid");
  }
  const readAt = asDate(read).toISOString();
  const pgSnapshot = parsePgSnapshot(snapshot);
  return encodeVersionedSnapshotToken(
    PROJECTION_SNAPSHOT_TOKEN_VERSION,
    [pgSnapshot, readAt, frameVersion],
  );
}

export function decodeSnapshotToken(token) {
  if (typeof token !== "string" || token.length > MAX_SNAPSHOT_TOKEN_LENGTH) {
    throw new FlameSourceError("flame_prompt_request_invalid");
  }
  const [version, body, extra] = token.split(".");
  if (![LEGACY_SNAPSHOT_TOKEN_VERSION, PROJECTION_SNAPSHOT_TOKEN_VERSION,
    PREVIOUS_RAW_SNAPSHOT_TOKEN_VERSION, RAW_SNAPSHOT_TOKEN_VERSION,
    CLASSIFIED_PREVIOUS_RAW_SNAPSHOT_TOKEN_VERSION,
    UNCLASSIFIED_RAW_SNAPSHOT_TOKEN_VERSION, LEGACY_PROJECTION_SNAPSHOT_TOKEN_VERSION].includes(version) ||
      !body || extra !== undefined ||
      !/^[A-Za-z0-9_-]+$/.test(body)) {
    throw new FlameSourceError("flame_prompt_request_invalid");
  }
  try {
    const decoded = Buffer.from(body, "base64url").toString("utf8");
    if (Buffer.from(decoded, "utf8").toString("base64url") !== body) {
      throw new Error("noncanonical_token");
    }
    const value = JSON.parse(decoded);
    const projected = [PROJECTION_SNAPSHOT_TOKEN_VERSION, LEGACY_PROJECTION_SNAPSHOT_TOKEN_VERSION].includes(version);
    const expectedLength = projected
      ? 3
      : 2;
    if (!Array.isArray(value) || value.length !== expectedLength) {
      throw new Error("invalid_payload");
    }
    const [snapshot, rawRead, pinnedFrameVersion] = value;
    const read = asDate(rawRead);
    if (read.toISOString() !== rawRead) throw new Error("noncanonical_read");
    const receipt = { snapshot: parsePgSnapshot(snapshot), read };
    if (projected) {
      if (
        ![FRAME_VERSION, PREVIOUS_FRAME_VERSION, COMPATIBLE_WORK_FRAME_VERSION].includes(
          pinnedFrameVersion,
        )
      ) {
        throw new Error("unsupported_frame_version");
      }
      receipt.frameVersion = pinnedFrameVersion;
    } else if (version === RAW_SNAPSHOT_TOKEN_VERSION) {
      receipt.normalizerVersions = NORMALIZER_VERSIONS;
    } else if ([CLASSIFIED_PREVIOUS_RAW_SNAPSHOT_TOKEN_VERSION, UNCLASSIFIED_RAW_SNAPSHOT_TOKEN_VERSION].includes(version)) {
      receipt.normalizerVersions = CODEX_V3_NORMALIZER_VERSIONS;
    } else if (version === PREVIOUS_RAW_SNAPSHOT_TOKEN_VERSION) {
      receipt.normalizerVersions = PREVIOUS_NORMALIZER_VERSIONS;
    } else {
      receipt.normalizerVersions = LEGACY_NORMALIZER_VERSIONS;
    }
    if ([RAW_SNAPSHOT_TOKEN_VERSION, CLASSIFIED_PREVIOUS_RAW_SNAPSHOT_TOKEN_VERSION, PROJECTION_SNAPSHOT_TOKEN_VERSION].includes(version)) {
      receipt.originClassificationVersion = ORIGIN_CLASSIFICATION_VERSION;
    }
    return receipt;
  } catch {
    throw new FlameSourceError("flame_prompt_request_invalid");
  }
}

export function classificationSnapshotQuery(query, receipt) {
  if (!query.includes("where c.workspace_id = p.workspace_id")) {
    throw new FlameSourceError("flame_snapshot_invalid");
  }
  return receipt.originClassificationVersion === ORIGIN_CLASSIFICATION_VERSION
    ? query
    : query.replace("where c.workspace_id = p.workspace_id", "where c.workspace_id = p.workspace_id and false");
}

const MAX_SIGNED_BIGINT = 9_223_372_036_854_775_807n;

function cursorInteger(value, { positive = false } = {}) {
  const text = String(value);
  if (!/^-?\d+$/.test(text)) throw new FlameSourceError("flame_work_cursor_invalid");
  const parsed = BigInt(text);
  if ((positive && parsed < 1n) || parsed < -MAX_SIGNED_BIGINT - 1n ||
      parsed > MAX_SIGNED_BIGINT) {
    throw new FlameSourceError("flame_work_cursor_invalid");
  }
  return parsed.toString();
}

export function encodeWorkCursor({ atMicroseconds, id }) {
  const timestamp = cursorInteger(atMicroseconds);
  const eventId = cursorInteger(id, { positive: true });
  const body = Buffer.from(JSON.stringify([timestamp, eventId]), "utf8").toString("base64url");
  const cursor = `${WORK_CURSOR_VERSION}.${body}`;
  if (cursor.length > MAX_WORK_CURSOR_LENGTH) {
    throw new FlameSourceError("flame_work_cursor_invalid");
  }
  return cursor;
}

export function decodeWorkCursor(cursor) {
  if (cursor === null || cursor === undefined || cursor === "") return null;
  if (typeof cursor !== "string" || cursor.length > MAX_WORK_CURSOR_LENGTH) {
    throw new FlameSourceError("flame_work_cursor_invalid");
  }
  const [version, body, extra] = cursor.split(".");
  if (version !== WORK_CURSOR_VERSION || !body || extra !== undefined ||
      !/^[A-Za-z0-9_-]+$/.test(body)) {
    throw new FlameSourceError("flame_work_cursor_invalid");
  }
  try {
    const decoded = Buffer.from(body, "base64url").toString("utf8");
    if (Buffer.from(decoded, "utf8").toString("base64url") !== body) {
      throw new Error("noncanonical_cursor");
    }
    const value = JSON.parse(decoded);
    if (!Array.isArray(value) || value.length !== 2) {
      throw new Error("invalid_cursor");
    }
    return {
      atMicroseconds: cursorInteger(value[0]),
      id: cursorInteger(value[1], { positive: true }),
    };
  } catch {
    throw new FlameSourceError("flame_work_cursor_invalid");
  }
}

function parseWorkLimit(value) {
  if (value === null || value === undefined || value === "") {
    return DEFAULT_WORK_DETAIL_LIMIT;
  }
  const text = String(value);
  if (!/^\d+$/.test(text)) throw new FlameSourceError("flame_work_request_invalid");
  const parsed = Number(text);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_WORK_DETAIL_LIMIT) {
    throw new FlameSourceError("flame_work_request_invalid");
  }
  return parsed;
}

function validateIntervalIdentity(personId, startAt, prefix) {
  if (!UUID_PATTERN.test(personId) || startAt.getTime() % BUCKET_MS !== 0) {
    throw new FlameSourceError(`flame_${prefix}_request_invalid`);
  }
}

function requestStart(value, prefix) {
  try {
    return asDate(value);
  } catch {
    throw new FlameSourceError(`flame_${prefix}_request_invalid`);
  }
}

function requestSnapshot(value, prefix) {
  try {
    return decodeSnapshotToken(value);
  } catch {
    throw new FlameSourceError(`flame_${prefix}_request_invalid`);
  }
}

function snapshotBounds(snapshotReceipt, startAt, read, prefix) {
  const oldest = read.getTime() - 25 * 60 * 60 * 1000;
  const snapshotEndMs = Math.floor(snapshotReceipt.read.getTime() / BUCKET_MS) * BUCKET_MS;
  const snapshotStartMs = snapshotEndMs - 24 * 60 * 60 * 1000;
  if (snapshotReceipt.read.getTime() < oldest) {
    throw new FlameSourceError(`flame_${prefix}_snapshot_expired`);
  }
  if (startAt.getTime() < snapshotStartMs || startAt.getTime() >= snapshotEndMs) {
    throw new FlameSourceError(`flame_${prefix}_request_out_of_range`);
  }
  return {
    bucketEnd: new Date(startAt.getTime() + BUCKET_MS),
    snapshotStart: new Date(snapshotStartMs),
    snapshotEnd: new Date(snapshotEndMs),
  };
}

function pullRequestFromRow(row) {
  const repository = String(row.repository_full_name);
  const number = Number(row.pull_request_number);
  if (!/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(repository) ||
      repository.split("/").some((part) => part === "." || part === "..") ||
      !Number.isSafeInteger(number) || number <= 0) {
    throw new FlameSourceError("flame_database_result_invalid");
  }
  return {
    number,
    url: `https://github.com/${repository}/pull/${number}`,
  };
}

export function dashboardWorkSummary(value) {
  if (value === null || value === undefined) return null;
  const summary = String(value).trim();
  if (summary === "" || WORK_CONTEXT_PREFIXES.some((prefix) =>
    summary.startsWith(prefix)
  )) return null;
  return summary;
}

function workFromRow(row, pullRequest = null) {
  const role = String(row.semantic_role);
  const sessionId = String(row.session_id);
  const summary = dashboardWorkSummary(row.summary);
  return {
    id: `${sessionId}:${role}`,
    sessionId,
    role,
    firstAt: asDate(row.first_at).toISOString(),
    lastAt: asDate(row.last_at).toISOString(),
    eventCount: count(row.event_count),
    summary,
    ...(row.is_automated_run === true ? { automatedRun: true } : {}),
    ...(pullRequest === null ? {} : { pullRequest }),
  };
}

function detailItemFromRow(row) {
  const content = row.content_excerpt === null || row.content_excerpt === undefined
    ? ""
    : String(row.content_excerpt);
  const contentBytes = row.content_byte_size === null || row.content_byte_size === undefined
    ? 0
    : count(row.content_byte_size);
  return {
    id: String(row.id),
    at: asDate(row.observed_at).toISOString(),
    role: String(row.message_role),
    content,
    truncated: contentBytes > Buffer.byteLength(content, "utf8"),
  };
}

function promptFromRow(row) {
  const content = row.content_excerpt === null || row.content_excerpt === undefined
    ? ""
    : String(row.content_excerpt);
  const contentBytes = row.content_byte_size === null || row.content_byte_size === undefined
    ? 0
    : count(row.content_byte_size);
  return {
    id: String(row.prompt_identity),
    sessionId: String(row.session_id),
    at: asDate(row.observed_at).toISOString(),
    content,
    truncated: contentBytes > Buffer.byteLength(content, "utf8"),
  };
}

async function runQuery(tx, text, params, signal) {
  if (signal?.aborted) throw new FlameSourceError("flame_request_aborted");
  const query = params === undefined ? tx.unsafe(text) : tx.unsafe(text, params);
  const cancel = () => {
    const cancellation = query.cancel?.();
    if (cancellation && typeof cancellation.catch === "function") {
      void cancellation.catch(() => {});
    }
  };
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    return await query;
  } finally {
    signal?.removeEventListener("abort", cancel);
  }
}

// Postgres.js BEGIN can wait for a client connection before runQuery gets a
// chance to observe cancellation. Reject that wait promptly; if BEGIN acquires
// later, its first runQuery sees the aborted signal and rolls back without
// invoking the caller. Keep observing the pending transaction's rejection.
function waitForTransaction(transaction, signal) {
  if (!signal) return transaction;
  return new Promise((resolve, reject) => {
    const abort = () => reject(new FlameSourceError("flame_request_aborted"));
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    transaction.then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", abort));
  });
}

function promptEvidenceFromRow(row) {
  const excerpt = row.content_excerpt === null || row.content_excerpt === undefined
    ? ""
    : String(row.content_excerpt);
  const contentBytes = count(row.content_byte_size ?? 0);
  return {
    excerpt,
    excerptTruncated: contentBytes > Buffer.byteLength(excerpt, "utf8"),
  };
}

export function buildFlamePayload({
  rows, roster, start, read, snapshot, frameVersion = null,
}) {
  if (rows.length !== roster.length * BUCKET_COUNT) {
    throw new FlameSourceError("flame_database_result_incomplete");
  }

  const startMs = asDate(start).getTime();
  const byPerson = new Map(roster.map((person) => [String(person.person_id), []]));
  for (const row of rows) {
    const personRows = byPerson.get(String(row.person_id));
    if (!personRows) throw new FlameSourceError("flame_database_result_invalid");
    personRows.push(row);
  }

  let latest = null;
  const people = roster.map((person) => {
    const personRows = byPerson.get(String(person.person_id));
    personRows.sort((left, right) => asDate(left.bucket_start) - asDate(right.bucket_start));
    for (let index = 0; index < BUCKET_COUNT; index += 1) {
      if (asDate(personRows[index].bucket_start).getTime() !== startMs + index * BUCKET_MS) {
        throw new FlameSourceError("flame_database_result_incomplete");
      }
    }
    const first = personRows[0];
    const total = [count(first.day_agent), count(first.day_subagent), count(first.day_other)];
    const buckets = personRows.map((row) => [
      count(row.agent), count(row.subagent), count(row.other), count(row.prompts),
    ]);
    if (buckets.some((bucket) =>
      bucket.slice(0, 3).some((value, index) => value > total[index])
    )) {
      throw new FlameSourceError("flame_database_result_invalid");
    }
    const automatedRuns = personRows.map((row) => count(row.automated_runs ?? 0));
    const automatedRunSessionCount = count(first.day_automated_runs ?? 0);
    if (automatedRunSessionCount > total.reduce((sum, n) => sum + n, 0) ||
        automatedRuns.some((n, i) => n > automatedRunSessionCount ||
          n > buckets[i].slice(0, 3).reduce((sum, value) => sum + value, 0))) {
      throw new FlameSourceError("flame_database_result_invalid");
    }
    const activeSeconds = buckets.reduce(
      (seconds, bucket) => seconds + (
        bucket.slice(0, 3).some((value) => value > 0) ? BUCKET_MS / 1000 : 0
      ),
      0,
    );
    if (first.latest !== null && first.latest !== undefined) {
      const observed = asDate(first.latest);
      latest = latest === null || observed > latest ? observed : latest;
    }
    const overview = frameVersion === null || !personRows.every(row => Array.isArray(row.work_rows))
      ? null : buildFrameOverview({
        personId: String(person.person_id), automatedRuns, rows: personRows, counts: buckets,
        summaries: (first.day_summaries ?? []).map(row => ({ ...row, summary: dashboardWorkSummary(row.summary) })),
      });
    return {
      ...(overview ? { overview } : {}),
      id: String(person.person_id),
      name: String(person.display_name).slice(0, 160),
      lastActivity: first.latest_activity === null || first.latest_activity === undefined
        ? null
        : asDate(first.latest_activity).toISOString(),
      activeSeconds,
      total,
      buckets,
      ...(automatedRunSessionCount > 0 ? { automatedRunSessionCount, automatedRuns } : {}),
    };
  });

  return {
    start: asDate(start).toISOString(),
    read: asDate(read).toISOString(),
    snapshot: frameVersion === null
      ? encodeSnapshotToken({ snapshot, read })
      : encodeProjectionSnapshotToken({ snapshot, read, frameVersion }),
    latest: latest?.toISOString() ?? null,
    coverage: {
      evidence: "observed_events",
      state: "partial",
      reason: "event_presence_not_continuous_attention",
    },
    people,
  };
}

export function buildFreshnessPayload(rows, maxPeople) {
  if (!Array.isArray(rows) || rows.length === 0 || rows.length > maxPeople) {
    throw new FlameSourceError("flame_database_result_invalid");
  }
  const first = rows[0];
  const read = asDate(first.read_at);
  const optionalDate = (value) => value === null || value === undefined
    ? null
    : asDate(value);
  const globals = {
    raw: optionalDate(first.raw_watermark),
    canonical: optionalDate(first.canonical_watermark),
    oldestPending: optionalDate(first.oldest_pending_normalize),
    pending: count(first.pending_normalize_count),
  };
  if ((globals.pending === 0) !== (globals.oldestPending === null) ||
      [globals.raw, globals.canonical, globals.oldestPending]
        .some((value) => value !== null && value > read)) {
    throw new FlameSourceError("flame_database_result_invalid");
  }

  const ids = new Set();
  const people = [];
  const windowStart = boardWindowStart(read);
  for (const row of rows) {
    const rowRead = asDate(row.read_at);
    const rowPending = count(row.pending_normalize_count);
    const same = rowRead.getTime() === read.getTime() &&
      optionalDate(row.raw_watermark)?.getTime() === globals.raw?.getTime() &&
      optionalDate(row.canonical_watermark)?.getTime() === globals.canonical?.getTime() &&
      optionalDate(row.oldest_pending_normalize)?.getTime() === globals.oldestPending?.getTime() &&
      rowPending === globals.pending;
    if (!same) throw new FlameSourceError("flame_database_result_invalid");
    if (row.person_id === null || row.person_id === undefined) {
      if (rows.length !== 1) throw new FlameSourceError("flame_database_result_invalid");
      continue;
    }
    const id = String(row.person_id);
    if (ids.has(id)) throw new FlameSourceError("flame_database_result_invalid");
    ids.add(id);
    const latest = optionalDate(row.latest_canonical_activity);
    if (latest !== null && latest > read) {
      throw new FlameSourceError("flame_database_result_invalid");
    }
    if (hasLeftBy(row.left_at, windowStart)) continue;
    people.push({ id, lastActivity: latest?.toISOString() ?? null });
  }

  const pendingAgeMs = globals.oldestPending === null
    ? 0
    : read.getTime() - globals.oldestPending.getTime();
  return {
    read: read.toISOString(),
    rawWatermark: globals.raw?.toISOString() ?? null,
    canonicalWatermark: globals.canonical?.toISOString() ?? null,
    oldestPendingNormalize: globals.oldestPending?.toISOString() ?? null,
    pendingNormalize: globals.pending,
    delayed: globals.pending > 0 && pendingAgeMs >= FRESHNESS_DELAY_MS,
    people,
  };
}

export function dashboardDatabaseUrl(databaseUrl) {
  const url = new URL(databaseUrl);
  url.searchParams.delete("application_name");
  // Dashboards use transaction-local state only. Route their inherited shared
  // credential without changing the worker's session-affine connection URL.
  const isSharedPooler = url.hostname === "pooler.supabase.com" ||
    url.hostname.endsWith(".pooler.supabase.com");
  if (isSharedPooler && (url.port === "" || url.port === "5432")) {
    url.port = "6543";
  }
  return url.toString();
}

export const OVERVIEW_AUTHORIZATION_SQL = `
select 'person' kind, pe.id::text id, pe.id::text person_id
  from telemetry.people pe
 where pe.workspace_id = $1 and pe.id = any($2::uuid[])
   and pe.github_id is distinct from 'sherlock-smoke'
   and split_part(pe.email, '@', 2) = $5 and split_part(pe.email, '@', 3) = ''
union all
select distinct 'session' kind, s.id::text id, s.person_id::text person_id
  from analytics.frame_evidence_revisions revision
  join telemetry.sessions s
    on s.workspace_id = revision.workspace_id and s.id = revision.session_id
   and s.person_id = revision.person_id
 where revision.id = any($8::bigint[]) and revision.workspace_id = $1
   and revision.frame_version = $6 and s.id = any($3::uuid[])
union all
select 'summary' kind, e.id::text id, null::text person_id from telemetry.events e
 where e.workspace_id = $1 and e.id = any($4::bigint[])
union all
select 'recovery' kind, b.manifest_sha256 id, b.person_id::text person_id
  from telemetry.thread_activity_recovery_batches b
 where b.workspace_id = $1 and b.manifest_sha256 = any($7::text[])
`;

function withoutFrameOverviews(payload) {
  return { ...payload, people: payload.people.map(({ overview, ...person }) => person) };
}

export class DirectFlameSource {
  constructor({
    databaseUrl,
    workspaceId,
    expectedEmailDomain,
    maxPeople = 500,
    projectionEnabled = true,
    timelineOverviews = true,
  }) {
    this.workspaceId = workspaceId;
    this.expectedEmailDomain = validateDashboardEmailDomain(expectedEmailDomain);
    this.maxPeople = maxPeople;
    this.projectionEnabled = projectionEnabled;
    this.timelineOverviews = timelineOverviews;
    this.applicationName = `sherlock-dashboard:${workspaceId}`;
    this.overviewAuthorizationRequests = 0;
    this.overviewSql = postgres(dashboardDatabaseUrl(databaseUrl), {
      prepare: false, max: 2, idle_timeout: null, connect_timeout: 10, max_lifetime: null,
      connection: { application_name: `${this.applicationName}:ov` },
    });
    this.sql = postgres(dashboardDatabaseUrl(databaseUrl), {
      prepare: false,
      max: 2,
      idle_timeout: null,
      connect_timeout: 10,
      max_lifetime: null,
      connection: { application_name: this.applicationName },
    });
    // Bar clicks (interval, work and prompt detail) are short, interactive
    // reads. Give them their own clients so they never queue behind a
    // two-minute timeline or MCP query on the shared pool.
    this.evidenceSql = postgres(dashboardDatabaseUrl(databaseUrl), {
      prepare: false, max: 2, idle_timeout: null, connect_timeout: 10, max_lifetime: null,
      connection: { application_name: `${this.applicationName}:ev` },
    });
  }

  async reserveCapacity() {
    // Warm the query and authorization clients. With transaction pooling, a successful
    // probe does not reserve PostgreSQL backends between transactions.
    const reservations = await Promise.allSettled([
      this.sql.reserve(),
      this.sql.reserve(),
      ...(this.overviewSql ? [this.overviewSql.reserve(), this.overviewSql.reserve()] : []),
    ]);
    const connections = reservations
      .filter((result) => result.status === "fulfilled")
      .map((result) => result.value);
    try {
      const failed = reservations.find((result) => result.status === "rejected");
      if (failed) throw failed.reason;
      await Promise.all(
        connections.map((connection) => connection.unsafe("select 1")),
      );
    } catch (error) {
      throw new FlameSourceError("flame_database_capacity_unavailable", {
        cause: error,
      });
    } finally {
      connections.forEach((connection) => connection.release());
    }
  }

  async close() {
    await Promise.all([
      this.sql.end({ timeout: 5 }),
      this.overviewSql?.end({ timeout: 5 }),
      this.evidenceSql?.end({ timeout: 5 }),
    ]);
  }

  async transaction(callback, {
    signal,
    statementTimeoutMs = DEFAULT_STATEMENT_TIMEOUT_MS,
    pool = this.sql,
    readOnly = true,
  } = {}) {
    try {
      if (signal?.aborted) throw new FlameSourceError("flame_request_aborted");
      if (!Number.isSafeInteger(statementTimeoutMs) || statementTimeoutMs < 1 || statementTimeoutMs > 2_147_483_647) {
        throw new FlameSourceError("flame_database_timeout_invalid");
      }
      const transaction = pool.begin(async (tx) => {
        // No parameters means postgres.js uses the simple protocol. PostgreSQL
        // runs these transaction-local settings together on the pinned backend.
        await runQuery(tx,
          // Only the excerpt-read audit writes, and only through its
          // security-definer function; everything else stays read-only.
          (readOnly !== false
            ? `set transaction isolation level repeatable read, read only; `
            : `set transaction isolation level read committed, read write; `) +
          `set local statement_timeout = '${statementTimeoutMs}ms'; set local role ${DATABASE_ROLE}`,
          undefined, signal);
        if (signal?.aborted) throw new FlameSourceError("flame_request_aborted");
        return await callback(tx);
      });
      if (pool === this.overviewSql) {
        // Keep queued transactions counted until PostgreSQL actually settles,
        // even when an HTTP deadline has already returned the counts fallback.
        this.overviewTransactions = (this.overviewTransactions ?? 0) + 1;
        transaction.then(() => { this.overviewTransactions--; }, () => { this.overviewTransactions--; });
      }
      return await waitForTransaction(transaction, signal);
    } catch (error) {
      if (error instanceof FlameSourceError) throw error;
      if (signal?.aborted) throw new FlameSourceError("flame_request_aborted");
      if (error?.code === "57014") {
        throw new FlameSourceError("flame_database_timeout", { cause: error });
      }
      throw new FlameSourceError("flame_database_unavailable", { cause: error });
    }
  }

  async readiness({ signal } = {}) {
    try {
      return await this.transaction(async (tx) => {
        const rows = await tx.unsafe(`
          select current_role = '${DATABASE_ROLE}' as backend_role,
                 current_setting('transaction_read_only') = 'on' as read_only,
                 has_table_privilege(current_role, 'telemetry.people', 'select') as can_read_people,
                 has_table_privilege(current_role, 'telemetry.events', 'select') as can_read_events
            from pg_roles where rolname = current_role
        `);
        if (!rows[0] || Object.values(rows[0]).some((value) => value !== true)) {
          throw new FlameSourceError("flame_database_reader_unsafe");
        }
        return { status: "ok", mode: "sherlock_backend_aggregate" };
      }, { signal });
    } catch (error) {
      const code = error instanceof FlameSourceError
        ? error.code
        : "flame_database_unavailable";
      return { status: "unavailable", reason: code };
    }
  }

  async fetchDay({ now, signal } = {}) {
    return await this.transaction(async (tx) => {
      const projectionEnabled = this.projectionEnabled !== false;
      const receipt = (await runQuery(tx,
        projectionEnabled
          ? `select transaction_timestamp() as now,
                pg_current_snapshot()::text as snapshot,
                exists (
                  select 1
                    from analytics.frame_projection_activations activation
                   where activation.workspace_id = $1
                     and activation.frame_version = $2
                ) frame_projection_active,
                exists (
                  select 1
                    from analytics.frame_projection_activations activation
                   where activation.workspace_id = $1
                     and activation.frame_version = $3
                ) compatible_work_projection_active,
                exists (
                  select 1 from analytics.frame_projection_activations activation
                   where activation.workspace_id = $1 and activation.frame_version = $4
                ) previous_frame_projection_active`
          : `select transaction_timestamp() as now,
                    pg_current_snapshot()::text as snapshot,
                    false as frame_projection_active,
                    false as compatible_work_projection_active`,
        projectionEnabled
          ? [this.workspaceId, FRAME_VERSION, COMPATIBLE_WORK_FRAME_VERSION, PREVIOUS_FRAME_VERSION]
          : undefined,
        signal,
      ))[0];
      const read = now ? asDate(now) : asDate(receipt.now);
      const start = boardWindowStart(read);
      const end = new Date(start.getTime() + BUCKET_COUNT * BUCKET_MS);
      const roster = await runQuery(tx,
        BOARD_PEOPLE_SQL,
        [this.workspaceId, this.maxPeople + 1, this.expectedEmailDomain, start.toISOString()],
        signal,
      );
      if (roster.length > this.maxPeople) {
        throw new FlameSourceError("flame_database_roster_too_large");
      }
      const selectedFrameVersion = receipt.frame_projection_active === true
        ? FRAME_VERSION
        : receipt.previous_frame_projection_active === true
          ? PREVIOUS_FRAME_VERSION
        : receipt.compatible_work_projection_active === true
          ? COMPATIBLE_WORK_FRAME_VERSION
          : null;
      const includeOverviews = this.timelineOverviews !== false;
      const rows = selectedFrameVersion === null
        ? await runQuery(tx, FLAME_SQL, [
          this.workspaceId,
          start.toISOString(),
          end.toISOString(),
          tx.array(NORMALIZER_VERSIONS),
          read.toISOString(),
          this.expectedEmailDomain,
        ], signal)
        : await runQuery(tx, includeOverviews ? PROJECTION_FLAME_SQL : PROJECTION_FLAME_COUNTS_SQL, [
          this.workspaceId,
          start.toISOString(),
          end.toISOString(),
          selectedFrameVersion,
          read.toISOString(),
          this.expectedEmailDomain,
        ], signal);
      const payload = buildFlamePayload({
        rows,
        roster,
        start,
        read,
        snapshot: receipt.snapshot,
        frameVersion: selectedFrameVersion,
      });
      const recovery = await readRecovery(tx, { workspaceId:this.workspaceId, read, snapshot:receipt.snapshot, expectedEmailDomain:this.expectedEmailDomain });
      const merged = mergeRecoveredTimeline(payload, recovery);
      if (!includeOverviews || selectedFrameVersion === null || !recovery.length) {
        return limitFrameOverviewPayload(merged);
      }
      const recoveryByPerson = new Map();
      for (const interval of recovery) {
        const owned = recoveryByPerson.get(interval.personId) ?? [];
        owned.push(interval);
        recoveryByPerson.set(interval.personId, owned);
      }
      const rowsByPerson = new Map();
      for (const row of rows) {
        const owned = rowsByPerson.get(String(row.person_id)) ?? [];
        owned.push(row);
        rowsByPerson.set(String(row.person_id), owned);
      }
      return limitFrameOverviewPayload({ ...merged, people: merged.people.map(person => {
        const owned = recoveryByPerson.get(person.id);
        if (!owned) return person;
        if (!rowsByPerson.has(person.id)) {
          const { overview, ...plain } = person;
          return plain;
        }
        const nativeRows = rowsByPerson.get(person.id).sort((a, b) => asDate(a.bucket_start) - asDate(b.bucket_start));
        const overviewRows = nativeRows.map(row => ({ ...row,
          work_rows: [...(row.work_rows ?? []), ...recoveredIntervalWork(owned, person.id, asDate(row.bucket_start).getTime())],
        }));
        const overview = buildFrameOverview({
          personId: person.id, automatedRuns: person.automatedRuns ?? [], counts: person.buckets,
          recoveryHashes: owned.map(interval => interval.sourceHash), rows: overviewRows,
          summaries: (nativeRows[0].day_summaries ?? []).map(row => ({ ...row, summary: dashboardWorkSummary(row.summary) })),
        });
        const { overview: discarded, ...plain } = person;
        return overview ? { ...plain, overview } : plain;
      }) });

    }, { signal, statementTimeoutMs: TIMELINE_STATEMENT_TIMEOUT_MS });
  }

  async authorizeFrameOverviews(payload, { signal } = {}) {
    const people = payload.people.filter(person => person.overview);
    if (!people.length) return payload;
    const metadata = people.map(person => getOverviewAuthorization(person.overview));
    // Only server-built, memory-resident previews may reach this cached path.
    if (metadata.some((value, i) => value === null || value.personId !== people[i].id)) {
      console.warn(JSON.stringify({ event: "overview_untrusted" }));
      return withoutFrameOverviews(payload);
    }
    if (Math.max(this.overviewAuthorizationRequests ?? 0, this.overviewTransactions ?? 0) >= 8) {
      console.warn(JSON.stringify({ event: "overview_auth_capacity" }));
      return withoutFrameOverviews(payload);
    }
    this.overviewAuthorizationRequests = (this.overviewAuthorizationRequests ?? 0) + 1;
    try {
      const authorizationSignal = signal
        ? AbortSignal.any([signal, AbortSignal.timeout(1500)]) : AbortSignal.timeout(1500);
      const sessionIds = [...new Set(metadata.flatMap(value => value.sessionIds))];
      const summaryIds = [...new Set(metadata.flatMap(value => value.summaryEventIds))];
      const grants = await this.transaction(tx => runQuery(tx, OVERVIEW_AUTHORIZATION_SQL, [
        this.workspaceId, tx.array(people.map(person => person.id)),
        tx.array(sessionIds), tx.array(summaryIds), this.expectedEmailDomain,
        decodeSnapshotToken(payload.snapshot).frameVersion,
        tx.array([...new Set(metadata.flatMap(value => value.recoveryHashes))]),
        tx.array([...new Set(metadata.flatMap(value => value.frameRevisionIds))]),
      ], authorizationSignal), { signal: authorizationSignal, statementTimeoutMs: 1000, pool: this.overviewSql ?? this.sql });
      const allowed = { person: new Set(), summary: new Set() };
      const sessionsByPerson = new Map(), recoveryByPerson = new Map();
      for (const grant of grants) {
        if (grant.kind === "session" || grant.kind === "recovery") {
          const grouped = grant.kind === "session" ? sessionsByPerson : recoveryByPerson;
          const ids = grouped.get(grant.person_id) ?? new Set();
          ids.add(String(grant.id)); grouped.set(grant.person_id, ids);
        } else allowed[grant.kind].add(String(grant.id));
      }
      let changed = false;
      const authorizedPeople = payload.people.map(person => {
        if (!person.overview) return person;
        if (allowed.person.has(person.id) && filterAuthorizedOverview(person.overview, {
          personId: person.id, recoveryHashes: recoveryByPerson.get(person.id) ?? new Set(),
          sessionIds: sessionsByPerson.get(person.id) ?? new Set(), summaryEventIds: allowed.summary,
        })) return person;
        changed = true;
        const { overview, ...plain } = person;
        return plain;
      });
      return changed ? { ...payload, people: authorizedPeople } : payload;
    } catch (error) {
      if (signal?.aborted) throw error;
      console.warn(JSON.stringify({ event: "overview_auth_failed" }));
      // Counts remain available when fresh excerpt authorization cannot be proved.
      return withoutFrameOverviews(payload);
    } finally {
      this.overviewAuthorizationRequests--;
    }
  }

  async fetchFreshness({ signal } = {}) {
    return await this.transaction(async (tx) => {
      const rows = await runQuery(tx, FRESHNESS_SQL, [
        this.workspaceId,
        this.expectedEmailDomain,
        tx.array(FRESHNESS_NORMALIZER_VERSIONS),
        this.maxPeople,
      ], signal);
      if (rows.length > this.maxPeople) {
        throw new FlameSourceError("flame_database_roster_too_large");
      }
      return buildFreshnessPayload(rows, this.maxPeople);
    }, { signal, statementTimeoutMs: FRESHNESS_STATEMENT_TIMEOUT_MS });
  }

  async fetchInterval({ personId, start, snapshot, signal, now }) {
    const startAt = requestStart(start, "interval");
    const snapshotReceipt = requestSnapshot(snapshot, "interval");
    const rawNormalizerVersions = snapshotReceipt.normalizerVersions ??
      NORMALIZER_VERSIONS;
    validateIntervalIdentity(personId, startAt, "interval");

    return await this.transaction(async (tx) => {
      const databaseRead = asDate((await runQuery(
        tx, "select transaction_timestamp() as now", undefined, signal,
      ))[0].now);
      const read = now ? asDate(now) : databaseRead;
      const bounds = snapshotBounds(snapshotReceipt, startAt, read, "interval");
      const projected = [FRAME_VERSION, PREVIOUS_FRAME_VERSION, COMPATIBLE_WORK_FRAME_VERSION]
        .includes(snapshotReceipt.frameVersion);
      const workLimit = INTERVAL_WORK_LIMIT + 1;
      // Projected work scans only the bar plus its 6 s slack: an activity
      // row's time is fixed across revisions, so the latest revision is the
      // same as over the day. Summaries are read day-wide below (COR-5727).
      const work = projected
        ? await runQuery(tx, classificationSnapshotQuery(PROJECTION_INTERVAL_WORK_SQL, snapshotReceipt), [
          this.workspaceId,
          snapshotReceipt.frameVersion,
          snapshotReceipt.snapshot,
          personId,
          startAt.toISOString(),
          bounds.bucketEnd.toISOString(),
          startAt.toISOString(),
          bounds.bucketEnd.toISOString(),
          this.expectedEmailDomain,
          workLimit,
        ], signal)
        : await runQuery(tx, classificationSnapshotQuery(INTERVAL_WORK_SQL, snapshotReceipt), [
          this.workspaceId,
          bounds.snapshotStart.toISOString(),
          bounds.snapshotEnd.toISOString(),
          tx.array(rawNormalizerVersions),
          snapshotReceipt.read.toISOString(),
          snapshotReceipt.snapshot,
          personId,
          startAt.toISOString(),
          bounds.bucketEnd.toISOString(),
          this.expectedEmailDomain,
          workLimit,
        ], signal);
      if (work.length === workLimit) {
        throw new FlameSourceError("flame_interval_work_result_too_large");
      }
      if (projected && work.length > 0) {
        const summaries = await runQuery(tx, PROJECTION_INTERVAL_SUMMARIES_SQL, [
          this.workspaceId,
          snapshotReceipt.frameVersion,
          snapshotReceipt.snapshot,
          personId,
          bounds.snapshotStart.toISOString(),
          bounds.snapshotEnd.toISOString(),
          tx.array([...new Set(work.map((row) => String(row.session_id)))]),
          this.expectedEmailDomain,
        ], signal);
        const summaryByWork = new Map(summaries.map((row) => [
          `${row.session_id}:${row.semantic_role}`,
          row.summary,
        ]));
        for (const row of work) {
          row.summary = summaryByWork.get(`${row.session_id}:${row.semantic_role}`) ?? null;
        }
      }
      const pullRequests = work.length === 0
        ? []
        : await runQuery(tx, INTERVAL_PULL_REQUESTS_SQL, [
          this.workspaceId,
          snapshotReceipt.snapshot,
          snapshotReceipt.read.toISOString(),
          tx.array([...new Set(work.map((row) => String(row.session_id)))]),
        ], signal);
      const pullRequestBySession = new Map(pullRequests.map((row) => [
        String(row.session_id),
        pullRequestFromRow(row),
      ]));
      const promptLimit = INTERVAL_PROMPT_LIMIT + 1;
      const prompts = projected
        ? await runQuery(tx, classificationSnapshotQuery(PROJECTION_INTERVAL_PROMPTS_SQL, snapshotReceipt), [
          this.workspaceId,
          snapshotReceipt.frameVersion,
          snapshotReceipt.snapshot,
          personId,
          // Prompts keep the snapshot day so a prompt identity seen earlier
          // that day is still counted once, like the timeline's own count.
          bounds.snapshotStart.toISOString(),
          bounds.snapshotEnd.toISOString(),
          startAt.toISOString(),
          bounds.bucketEnd.toISOString(),
          this.expectedEmailDomain,
          promptLimit,
        ], signal)
        : await runQuery(tx, classificationSnapshotQuery(INTERVAL_PROMPTS_SQL, snapshotReceipt), [
          this.workspaceId,
          bounds.snapshotStart.toISOString(),
          bounds.snapshotEnd.toISOString(),
          tx.array(rawNormalizerVersions),
          snapshotReceipt.read.toISOString(),
          snapshotReceipt.snapshot,
          personId,
          startAt.toISOString(),
          bounds.bucketEnd.toISOString(),
          this.expectedEmailDomain,
          promptLimit,
        ], signal);
      if (prompts.length === promptLimit) {
        throw new FlameSourceError("flame_interval_prompt_result_too_large");
      }
      const recovered = recoveredIntervalWork(await readRecovery(tx, { workspaceId:this.workspaceId, read:snapshotReceipt.read, snapshot:snapshotReceipt.snapshot, expectedEmailDomain:this.expectedEmailDomain }), personId, startAt.getTime());
      const nativeWork = work.map((row) => workFromRow(
          row,
          pullRequestBySession.get(String(row.session_id)) ?? null,
        ));
      if (nativeWork.length + recovered.length > INTERVAL_WORK_LIMIT) throw new FlameSourceError("flame_interval_work_result_too_large");
      return {
        personId, start: startAt.toISOString(), snapshot,
        work: [...nativeWork, ...recovered].sort((a,b)=>Date.parse(a.firstAt)-Date.parse(b.firstAt) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
        prompts: prompts.map(promptFromRow),
      };
    }, { signal, pool: this.evidenceSql ?? this.sql });
  }

  async fetchWork({
    personId, start, sessionId, role, snapshot, cursor, limit, signal, now,
  }) {
    const startAt = requestStart(start, "work");
    const snapshotReceipt = requestSnapshot(snapshot, "work");
    const rawNormalizerVersions = snapshotReceipt.normalizerVersions ??
      NORMALIZER_VERSIONS;
    validateIntervalIdentity(personId, startAt, "work");
    if (!UUID_PATTERN.test(sessionId) ||
        !["agent", "subagent", "unclassified"].includes(role)) {
      throw new FlameSourceError("flame_work_request_invalid");
    }
    const decodedCursor = decodeWorkCursor(cursor);
    const pageSize = parseWorkLimit(limit);

    return await this.transaction(async (tx) => {
      const databaseRead = asDate((await runQuery(
        tx, "select transaction_timestamp() as now", undefined, signal,
      ))[0].now);
      const read = now ? asDate(now) : databaseRead;
      const bounds = snapshotBounds(snapshotReceipt, startAt, read, "work");
      const projected = [FRAME_VERSION, PREVIOUS_FRAME_VERSION, COMPATIBLE_WORK_FRAME_VERSION]
        .includes(snapshotReceipt.frameVersion);
      const bucketStartMicroseconds = BigInt(startAt.getTime()) * 1000n;
      const bucketEndMicroseconds = BigInt(bounds.bucketEnd.getTime()) * 1000n;
      if (decodedCursor) {
        const cursorMicroseconds = BigInt(decodedCursor.atMicroseconds);
        if (cursorMicroseconds < bucketStartMicroseconds ||
            cursorMicroseconds >= bucketEndMicroseconds) {
          throw new FlameSourceError("flame_work_cursor_invalid");
        }
      }
      const cursorAtMicroseconds = decodedCursor?.atMicroseconds ??
        bucketStartMicroseconds.toString();
      const cursorId = decodedCursor?.id ?? "0";
      const resultRows = projected
        ? await runQuery(tx, classificationSnapshotQuery(PROJECTION_WORK_DETAIL_SQL, snapshotReceipt), [
          this.workspaceId,
          snapshotReceipt.frameVersion,
          snapshotReceipt.snapshot,
          personId,
          startAt.toISOString(),
          bounds.bucketEnd.toISOString(),
          sessionId,
          role,
          cursorAtMicroseconds,
          cursorId,
          this.expectedEmailDomain,
          pageSize + 1,
        ], signal)
        : await runQuery(tx, classificationSnapshotQuery(WORK_DETAIL_SQL, snapshotReceipt), [
          this.workspaceId,
          bounds.snapshotStart.toISOString(),
          bounds.snapshotEnd.toISOString(),
          tx.array(rawNormalizerVersions),
          snapshotReceipt.read.toISOString(),
          snapshotReceipt.snapshot,
          personId,
          startAt.toISOString(),
          bounds.bucketEnd.toISOString(),
          sessionId,
          role,
          cursorAtMicroseconds,
          cursorId,
          this.expectedEmailDomain,
          pageSize + 1,
        ], signal);
      if (resultRows.length === 0) throw new FlameSourceError("flame_work_request_not_found");
      const header = workFromRow(resultRows[0]);
      const itemRows = resultRows.filter((row) => row.id !== null && row.id !== undefined);
      const hasMore = itemRows.length > pageSize;
      const pageRows = hasMore ? itemRows.slice(0, pageSize) : itemRows;
      const nextCursor = hasMore
        ? encodeWorkCursor({
          atMicroseconds: pageRows.at(-1).observed_at_microseconds,
          id: pageRows.at(-1).id,
        })
        : null;
      return {
        personId,
        start: startAt.toISOString(),
        snapshot,
        workId: header.id,
        sessionId,
        role,
        firstAt: header.firstAt,
        lastAt: header.lastAt,
        eventCount: header.eventCount,
        ...(header.automatedRun ? { automatedRun: true } : {}),
        items: pageRows.map(detailItemFromRow),
        nextCursor,
      };
    }, { signal, pool: this.evidenceSql ?? this.sql });
  }

  async fetchPromptEvidence({ personId, start, snapshot, signal, now }) {
    const startAt = requestStart(start, "prompt");
    const snapshotReceipt = requestSnapshot(snapshot, "prompt");
    const rawNormalizerVersions = snapshotReceipt.normalizerVersions ??
      NORMALIZER_VERSIONS;
    validateIntervalIdentity(personId, startAt, "prompt");

    return await this.transaction(async (tx) => {
      const databaseRead = asDate((await runQuery(
        tx, "select transaction_timestamp() as now", undefined, signal,
      ))[0].now);
      const read = now ? asDate(now) : databaseRead;
      const bounds = snapshotBounds(snapshotReceipt, startAt, read, "prompt");
      const projected = [FRAME_VERSION, PREVIOUS_FRAME_VERSION, COMPATIBLE_WORK_FRAME_VERSION]
        .includes(snapshotReceipt.frameVersion);
      const rows = projected
        ? await runQuery(tx, classificationSnapshotQuery(PROJECTION_INTERVAL_PROMPTS_SQL, snapshotReceipt), [
          this.workspaceId,
          snapshotReceipt.frameVersion,
          snapshotReceipt.snapshot,
          personId,
          // Prompts keep the snapshot day so a prompt identity seen earlier
          // that day is still counted once, like the timeline's own count.
          bounds.snapshotStart.toISOString(),
          bounds.snapshotEnd.toISOString(),
          startAt.toISOString(),
          bounds.bucketEnd.toISOString(),
          this.expectedEmailDomain,
          MCP_PROMPT_EVIDENCE_LIMIT,
        ], signal)
        : await runQuery(tx, classificationSnapshotQuery(INTERVAL_PROMPTS_SQL, snapshotReceipt), [
          this.workspaceId,
          bounds.snapshotStart.toISOString(),
          bounds.snapshotEnd.toISOString(),
          tx.array(rawNormalizerVersions),
          snapshotReceipt.read.toISOString(),
          snapshotReceipt.snapshot,
          personId,
          startAt.toISOString(),
          bounds.bucketEnd.toISOString(),
          this.expectedEmailDomain,
          MCP_PROMPT_EVIDENCE_LIMIT,
        ], signal);
      const eligiblePromptCount = rows.length === 0
        ? 0
        : count(rows[0].eligible_prompt_count);
      return {
        personId,
        start: startAt.toISOString(),
        snapshot,
        eligiblePromptCount,
        prompts: rows.map(promptEvidenceFromRow),
      };
    }, { signal, pool: this.evidenceSql ?? this.sql });
  }
}
