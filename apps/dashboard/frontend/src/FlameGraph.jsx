import { averageParallelism, formatParallelism } from "./parallelism.js";
import { overviewMatchesEvidence } from "../../src/shared/frame-overview.js";
import { assessSingleAgentHour, describeSingleAgentHour } from "../../src/shared/single-agent-window.js";
import { formatObservedTokens } from "./observed-tokens.js";
import { createPortal } from "react-dom";
import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  Bar,
  Cell,
  ComposedChart,
  Line,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";

import {
  BUCKET_COUNT,
  BUCKET_MS,
  adaptIntervalEvidence,
  adaptWorkEvidence,
  createTimeAxisTicks,
  getGlobalPeak,
  getPersonActivityStatus,
} from "./flame-data.js";

const LANE_HEIGHT = 82;
const MIN_PROMPT_STEM_LENGTH = 8;
const MAX_PROMPT_STEM_LENGTH = 17;

export const PERSON_RANK_OPTIONS = [
  { value: "roster", label: "Name" },
  { value: "active-time", label: "Observed active hours" },
  { value: "work-volume", label: "Work volume" },
  { value: "parallelism", label: "Average parallelism" },
  { value: "observed-tokens", label: "Observed tokens" },
  { value: "peak-sessions", label: "Peak sessions" },
  { value: "prompts", label: "Prompts" },
  { value: "subagents", label: "Subagents" },
];

export const DEFAULT_PERSON_RANK = "work-volume";

const timeFormatter = new Intl.DateTimeFormat(undefined, {
  hour: "numeric",
  minute: "2-digit",
});

function formatTime(value) {
  return timeFormatter.format(new Date(value));
}

function formatSessionCount(value) {
  return `${value} observed ${value === 1 ? "session" : "sessions"}`;
}

function formatPromptCount(value) {
  return `${value} ${value === 1 ? "prompt" : "prompts"}`;
}

function sessionTimeSeconds({ buckets }) {
  return buckets.reduce((sum, bucket) => sum + bucket.activity, 0) * (BUCKET_MS / 1000);
}

function personRankValue(person, rankBy) {
  if (rankBy === "active-time") return person.activeSeconds;
  if (rankBy === "parallelism") return averageParallelism(sessionTimeSeconds(person), person.activeSeconds);
  if (rankBy === "work-volume") return sessionTimeSeconds(person);
  if (rankBy === "observed-tokens") return person.observedTokens?.knownTokens ?? -1;
  if (rankBy === "peak-sessions") {
    return person.buckets.reduce(
      (peak, bucket) => Math.max(peak, bucket.activity),
      0,
    );
  }
  if (rankBy === "prompts") {
    return person.buckets.reduce((total, bucket) => total + bucket.prompts, 0);
  }
  if (rankBy === "subagents") return person.total[1];
  return 0;
}

/** Returns a ranked view without mutating the API's roster ordering. */
export function rankPeople(people, rankBy) {
  if (rankBy === "roster") return people;
  return people
    .map((person, index) => ({ person, index, value: personRankValue(person, rankBy) }))
    .sort((left, right) => (
      right.value - left.value ||
      (rankBy === "work-volume" ? right.person.activeSeconds - left.person.activeSeconds : 0) ||
      left.index - right.index
    ))
    .map(({ person }) => person);
}

/** Limit exceptional buckets on the shared display scale without changing source counts. */
export function getActivityDisplayScale(people) {
  const values = people.flatMap((person) => person.buckets
    .map((bucket) => bucket.activity)
    .filter((value) => value > 0))
    .sort((left, right) => left - right);
  const fullPeak = values.at(-1) ?? 0;
  if (values.length < 4) {
    const previousPeak = values.at(-2) ?? fullPeak;
    const isolatedOutlier = fullPeak > Math.max(10, previousPeak * 4);
    return Math.max(1, isolatedOutlier ? previousPeak : fullPeak);
  }

  const upperQuartile = values[Math.floor((values.length - 1) * 0.75)];
  const cutoff = Math.max(10, upperQuartile * 4);
  const typicalPeak = values.filter((value) => value <= cutoff).at(-1) ?? fullPeak;
  return Math.max(1, typicalPeak);
}

/** Keep the plotted stack within the scale while retaining exact counts on the point. */
export function capActivityForDisplay(point, peak) {
  const ratio = point.activity > peak ? peak / point.activity : 1;
  return {
    ...point,
    isCapped: ratio < 1,
    chartAgent: point.agent * ratio,
    chartSubagent: point.subagent * ratio,
    chartUnclassified: point.unclassified * ratio,
  };
}

async function apiFailure(response, fallback) {
  let code = fallback;
  try {
    const body = await response.json();
    if (typeof body?.error === "string") code = body.error;
  } catch {
    // The status-specific fallback still gives the drawer actionable copy.
  }
  const error = new Error(code);
  error.apiCode = code;
  return error;
}

function evidenceErrorCopy(subject, reason) {
  if (reason?.endsWith("_snapshot_expired")) {
    return `This timeline snapshot has expired. Refresh the timeline to load ${subject} evidence.`;
  }
  if (reason === "flame_database_timeout") {
    return `${subject[0].toUpperCase()}${subject.slice(1)} evidence took too long to load. Try again.`;
  }
  if (reason === "flame_evidence_mismatch") {
    return `${subject[0].toUpperCase()}${subject.slice(1)} evidence did not match this timeline snapshot. Refresh the timeline and try again.`;
  }
  if (reason?.endsWith("_request_not_found")) {
    return `This ${subject} is no longer present in the selected snapshot.`;
  }
  return `${subject[0].toUpperCase()}${subject.slice(1)} evidence is temporarily unavailable. Try again.`;
}

function evidenceFailureReason(error) {
  if (error?.apiCode) return error.apiCode;
  return error?.name === "FlameDataError" || /does not match|overlap|out of order/.test(error?.message)
    ? "flame_evidence_mismatch"
    : "flame_database_unavailable";
}

function needsTimelineRefresh(reason) {
  return reason?.endsWith("_snapshot_expired") || reason?.endsWith("_request_not_found") ||
    reason === "flame_evidence_mismatch";
}

function formatDuration(seconds) {
  if (seconds === 0) return "0m";
  if (seconds < 60) return "<1m";

  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  if (hours === 0) return `${minutes}m`;
  if (remainingMinutes === 0) return `${hours}h`;
  return `${hours}h ${remainingMinutes}m`;
}

export function formatActiveTime(seconds) {
  return `${formatDuration(seconds)} active`;
}

function formatWindowDuration(windowMinutes) {
  if (windowMinutes % 60 === 0) {
    const hours = windowMinutes / 60;
    return `${hours} ${hours === 1 ? "hour" : "hours"}`;
  }
  return `${windowMinutes} minutes`;
}

function describeActiveTime(seconds, windowMinutes) {
  const windowLabel = formatWindowDuration(windowMinutes);
  if (seconds === 0) return `0 minutes active in the last ${windowLabel}`;
  if (seconds < 60) return `Less than 1 minute active in the last ${windowLabel}`;

  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  const parts = [];
  if (hours > 0) parts.push(`${hours} ${hours === 1 ? "hour" : "hours"}`);
  if (remainingMinutes > 0) {
    parts.push(`${remainingMinutes} ${remainingMinutes === 1 ? "minute" : "minutes"}`);
  }
  return `${parts.join(" ")} active in the last ${windowLabel}`;
}

function clamp(value, minimum, maximum) {
  return Math.min(Math.max(value, minimum), Math.max(minimum, maximum));
}

export function getBucketCenterX(index, chartWidth, bucketCount = BUCKET_COUNT) {
  const boundedIndex = clamp(index, 0, bucketCount - 1);
  return ((boundedIndex + 0.5) / bucketCount) * chartWidth;
}

function BucketHover({ active, payload, onBucketChange }) {
  const index = active ? payload?.find((entry) => entry?.payload)?.payload?.index : undefined;

  useLayoutEffect(() => {
    onBucketChange(Number.isInteger(index) ? index : null);
  }, [index, onBucketChange]);

  return null;
}

export function BucketSummary({ point }) {
  return (
    <output className="flame-bucket-summary" role="status" aria-atomic="true">
      <div className="flame-bucket-heading">
        <time dateTime={new Date(point.startMs).toISOString()}>
          {formatTime(point.startMs)}–{formatTime(point.endMs)}
        </time>
        <strong>{formatSessionCount(point.activity)}</strong>
      </div>
      <dl className="flame-hover-counts">
        <dt>Prompts</dt><dd>{point.prompts}</dd>
        {point.automatedRuns > 0 && (
          <><dt>Automated runs</dt><dd title="Included in activity sessions">{point.automatedRuns}</dd></>
        )}
      </dl>
      {point.isCapped && <p className="flame-bucket-capped">Bar shortened to fit scale</p>}
    </output>
  );
}

export function BucketCursor({
  bucketCount = BUCKET_COUNT,
  payloadIndex,
  left,
  top,
  width,
  height,
}) {
  const index = Number(payloadIndex);
  if (
    payloadIndex == null
    || !Number.isInteger(index)
    || !Number.isFinite(left)
    || !Number.isFinite(top)
    || !Number.isFinite(width)
    || !Number.isFinite(height)
    || width <= 0
  ) {
    return null;
  }

  const x = left + getBucketCenterX(index, width, bucketCount);
  return (
    <line
      className="flame-bucket-hover"
      x1={x}
      x2={x}
      y1={top}
      y2={top + height}
      aria-hidden="true"
      pointerEvents="none"
      vectorEffect="non-scaling-stroke"
    />
  );
}

function promptStemLength(prompts, promptPeak) {
  const magnitude = Math.log1p(prompts) / Math.log1p(Math.max(1, promptPeak));
  return MIN_PROMPT_STEM_LENGTH
    + magnitude * (MAX_PROMPT_STEM_LENGTH - MIN_PROMPT_STEM_LENGTH);
}

function PromptStem({ cx, cy, payload, personName, promptPeak }) {
  if (!payload?.prompts || !Number.isFinite(cx) || !Number.isFinite(cy)) {
    return null;
  }

  const length = promptStemLength(payload.prompts, promptPeak);
  const label = `${personName}, ${formatTime(payload.startMs)}–${formatTime(payload.endMs)}: ${payload.prompts} ${payload.prompts === 1 ? "prompt" : "prompts"}`;

  return (
    <g
      className="flame-prompt-stem"
      role="img"
      aria-label={label}
      data-bucket-index={payload.index}
      data-prompt-count={payload.prompts}
      data-stem-length={length.toFixed(2)}
    >
      <title>{label}</title>
      <line
        className="flame-prompt-stem__line"
        x1={cx}
        y1={cy}
        x2={cx}
        y2={cy + length}
        vectorEffect="non-scaling-stroke"
      />
      <line
        className="flame-prompt-stem__hit-area"
        x1={cx}
        y1={cy}
        x2={cx}
        y2={cy + length}
        vectorEffect="non-scaling-stroke"
        aria-hidden="true"
      />
      <circle
        className="flame-prompt-stem__cap"
        cx={cx}
        cy={cy + length}
        r={1.5}
        vectorEffect="non-scaling-stroke"
      />
    </g>
  );
}

function roleLabel(role) {
  return role === "agent" ? "Agent" : role === "subagent" ? "Subagent" : "Unclassified";
}

function EvidenceLimits() {
  return (
    <details className="flame-detail__disclosure">
      <summary>Evidence limits</summary>
      <div>
        <p>Times mark the first and last observed source events, not continuous activity.</p>
        <p>Truncated means Sherlock is showing only the stored database excerpt (up to 1,024 UTF-8 bytes), not the full source content.</p>
        <p>File-touch evidence is unavailable because tool payloads are not canonical fields.</p>
      </div>
    </details>
  );
}

function DrawerCloseButton({ closing, onClose }) {
  return (
    <button
      type="button"
      className="flame-detail__close"
      disabled={closing}
      onClick={onClose}
    >
      <svg aria-hidden="true" focusable="false" viewBox="0 0 24 24">
        <path d="M6 6 18 18M18 6 6 18" />
      </svg>
      <span className="visually-hidden">Close interval details</span>
    </button>
  );
}

function PullRequestLink({ pullRequest }) {
  return (
    <a
      className="flame-detail__pull-request"
      href={pullRequest.url}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={`Open PR #${pullRequest.number} on GitHub`}
    >
      PR #{pullRequest.number}
      <svg aria-hidden="true" focusable="false" viewBox="0 0 16 16">
        <path d="M5 11 11 5M6 5h5v5" />
      </svg>
    </a>
  );
}

function IntervalOverview({
  person,
  point,
  transition,
  onClose,
  evidence,
  onRetry,
  onRefresh,
  onOpenWork,
  showAdditionalWork,
  onToggleAdditionalWork,
  stale,
  closing,
}) {
  const headingId = `flame-detail-${person.id.replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const primaryWork = evidence.work.filter(({ summary, pullRequest }) =>
    summary !== null || pullRequest !== null
  );
  const additionalWork = evidence.work.filter(({ summary, pullRequest }) =>
    summary === null && pullRequest === null
  );
  const visibleWork = showAdditionalWork || primaryWork.length === 0
    ? [...primaryWork, ...additionalWork]
    : primaryWork;

  function workRow(work) {
    const label = work.summary ?? (work.automatedRun ? "Automated run" : `${roleLabel(work.role)} session`);
    const contents = (
      <>
        <i className={`flame-key flame-key--${work.role}`} aria-hidden="true" />
        <span className="flame-detail__work-copy">
          <strong className={work.summary ? undefined : "flame-detail__work-generic"}>{label}</strong>
          <span>
            <b>{work.automatedRun ? "Automated run" : roleLabel(work.role)}</b>
            <span aria-hidden="true">·</span>
            <time dateTime={new Date(work.firstAtMs).toISOString()}>{formatTime(work.firstAtMs)}</time>
            <span aria-hidden="true">–</span>
            <time dateTime={new Date(work.lastAtMs).toISOString()}>{formatTime(work.lastAtMs)}</time>
            <span aria-hidden="true">·</span>
            <small>{work.evidenceSource === "observed_ongoing_turn_interval" ? "Recorded ongoing turn window" : work.evidenceSource === "completed_turn_interval" ? "Recorded turn timing · transcript detail unavailable" : `${work.eventCount} ${work.eventCount === 1 ? "event" : "events"}`}</small>
          </span>
        </span>
        <span className="flame-detail__chevron" aria-hidden="true">›</span>
      </>
    );
    return (
      <li key={work.id}>
        <button type="button" disabled={["completed_turn_interval", "observed_ongoing_turn_interval"].includes(work.evidenceSource)} onClick={() => onOpenWork(work)}>{contents}</button>
        {work.pullRequest && (
          <PullRequestLink pullRequest={work.pullRequest} />
        )}
      </li>
    );
  }

  return (
    <div
      className="flame-detail__view"
      data-view="overview"
      data-transition={transition}
    >
      <header className="flame-detail__header">
        <div>
          <p className="flame-detail__eyebrow">Frame evidence</p>
          <h2>
            <span id={headingId}>{person.name}</span>
            <span aria-hidden="true"> · </span>
            <span className="flame-detail__range">
              <time dateTime={new Date(point.startMs).toISOString()}>{formatTime(point.startMs)}</time>
              <span aria-hidden="true">–</span>
              <time dateTime={new Date(point.endMs).toISOString()}>{formatTime(point.endMs)}</time>
            </span>
          </h2>
          <p className="flame-detail__totals">
            {formatSessionCount(point.activity)}
            <span aria-hidden="true"> · </span>
            {formatPromptCount(point.prompts)}
          </p>
          {stale && <p className="flame-detail__stale">Showing the last successful timeline read.</p>}
        </div>
        <DrawerCloseButton closing={closing} onClose={onClose} />
      </header>

      {evidence.state === "loading" ? (
        <p className="flame-detail__state" role="status">Loading frame evidence…</p>
      ) : evidence.state === "error" ? (
        <div className="flame-detail__state flame-detail__error" role="alert">
          <p>{evidenceErrorCopy("frame", evidence.reason)}</p>
          <button
            type="button"
            onClick={needsTimelineRefresh(evidence.reason) ? onRefresh : onRetry}
          >
            {needsTimelineRefresh(evidence.reason) ? "Refresh timeline" : "Retry"}
          </button>
        </div>
      ) : evidence.state === "ready" && (
        <div className="flame-detail__body">
          {evidence.enrichment === "loading" && (
            <p className="flame-detail__partial" role="status">Loading prompt excerpts and PR links…</p>
          )}
          {["error", "mismatch"].includes(evidence.enrichment) && (
            <div className="flame-detail__partial" role="status">
              <p>{evidence.enrichment === "mismatch"
                ? "Detailed evidence changed after this timeline. Refresh the timeline to reconcile it."
                : evidenceErrorCopy("frame", evidence.reason)}</p>
              <button type="button" onClick={evidence.enrichment === "mismatch" || needsTimelineRefresh(evidence.reason) ? onRefresh : onRetry}>
                {evidence.enrichment === "mismatch" || needsTimelineRefresh(evidence.reason) ? "Refresh timeline" : "Retry details"}
              </button>
            </div>
          )}
          {evidence.prompts.length > 0 && (
            <details className="flame-detail__prompts">
              <summary>{evidence.prompts.length} human {evidence.prompts.length === 1 ? "prompt" : "prompts"}</summary>
              <ol>
                {evidence.prompts.map((prompt) => (
                  <li key={prompt.id}>
                    <header>
                      <strong>Submitted prompt</strong>
                      <time dateTime={new Date(prompt.atMs).toISOString()}>{formatTime(prompt.atMs)}</time>
                      {prompt.truncated && <span>Excerpt</span>}
                    </header>
                    <p>{prompt.content || "Stored prompt excerpt was empty."}</p>
                  </li>
                ))}
              </ol>
            </details>
          )}
          <section className="flame-detail__section" aria-labelledby={`${headingId}-work`}>
            <h3 id={`${headingId}-work`}>Active work</h3>
            {evidence.workIncomplete && (
              <p className="flame-detail__partial" role="status">
                Some session-role evidence changed after this timeline snapshot and is omitted
                until the next timeline refresh.
              </p>
            )}
            {evidence.work.length === 0 ? (
              <p className="flame-detail__empty">No work-session evidence observed in this interval.</p>
            ) : (
              <>
                {visibleWork.length > 0 && (
                  <ul className="flame-detail__work">{visibleWork.map(workRow)}</ul>
                )}
                {additionalWork.length > 0 && primaryWork.length > 0 && (
                  <button
                    type="button"
                    className="flame-detail__work-expander"
                    aria-expanded={showAdditionalWork}
                    onClick={onToggleAdditionalWork}
                  >
                    {showAdditionalWork ? "Hide" : "Show"} {additionalWork.length} more {additionalWork.length === 1 ? "session" : "sessions"}
                  </button>
                )}
              </>
            )}
          </section>
        </div>
      )}
    </div>
  );
}

function WorkDetail({
  work,
  pullRequest,
  evidence,
  onBack,
  onClose,
  onRetry,
  onRefresh,
  onLoadMore,
  stale,
  closing,
}) {
  const headingId = `flame-work-${work.workId.replace(/[^a-zA-Z0-9_-]/g, "")}`;
  return (
    <div
      className="flame-detail__view"
      data-view="work"
      data-transition={work.transition}
    >
      <header className="flame-detail__header flame-detail__header--work">
        <button type="button" className="flame-detail__back" onClick={onBack}>
          <svg aria-hidden="true" focusable="false" viewBox="0 0 24 24">
            <path d="m15 18-6-6 6-6" />
          </svg>
          <span>Back to frame</span>
        </button>
        <DrawerCloseButton closing={closing} onClose={onClose} />
      </header>
      <div className="flame-detail__work-heading">
        <p className="flame-detail__eyebrow">Session evidence</p>
        <h2 id={headingId}>{work.automatedRun ? "Automated run" : `${roleLabel(work.role)} session`}</h2>
        <div className="flame-detail__work-meta">
          <p>
            <time dateTime={new Date(work.firstAtMs).toISOString()}>{formatTime(work.firstAtMs)}</time>
            <span aria-hidden="true">–</span>
            <time dateTime={new Date(work.lastAtMs).toISOString()}>{formatTime(work.lastAtMs)}</time>
            <span aria-hidden="true"> · </span>
            {work.eventCount} observed {work.eventCount === 1 ? "event" : "events"}
          </p>
          {pullRequest && <PullRequestLink pullRequest={pullRequest} />}
        </div>
        {stale && <p className="flame-detail__stale">Showing the last successful timeline read.</p>}
      </div>

      {evidence.state === "loading" ? (
        <p className="flame-detail__state" role="status">Loading session evidence…</p>
      ) : evidence.state === "error" ? (
        <div className="flame-detail__state flame-detail__error" role="alert">
          <p>{evidenceErrorCopy("session", evidence.reason)}</p>
          <button
            type="button"
            onClick={needsTimelineRefresh(evidence.reason) ? onRefresh : onRetry}
          >
            {needsTimelineRefresh(evidence.reason) ? "Refresh timeline" : "Retry"}
          </button>
        </div>
      ) : evidence.state === "ready" && (
        <div className="flame-detail__body">
          <section className="flame-detail__section" aria-labelledby={`${headingId}-conversation`}>
            <h3 id={`${headingId}-conversation`}>Conversation</h3>
            {evidence.items.length === 0 ? (
              <p className="flame-detail__empty">No stored conversation turns were observed for this work row.</p>
            ) : (
              <ol className="flame-detail__items">
                {evidence.items.map((item) => (
                  <li key={item.id} data-role={item.role}>
                    <header>
                      <strong>{item.role}</strong>
                      <time dateTime={new Date(item.atMs).toISOString()}>{formatTime(item.atMs)}</time>
                      {item.truncated && <span>Truncated</span>}
                    </header>
                    <p>{item.content || "Stored event content was empty."}</p>
                  </li>
                ))}
              </ol>
            )}
          </section>
          {evidence.nextCursor && !evidence.moreError && (
            <button
              type="button"
              className="flame-detail__more flame-detail__more--session"
              onClick={onLoadMore}
              disabled={evidence.loadingMore}
            >
              {evidence.loadingMore ? "Loading more…" : "Load more session evidence"}
            </button>
          )}
          {evidence.moreError && (
            <div className="flame-detail__more-error flame-detail__more-error--session" role="alert">
              <p>{evidenceErrorCopy("session", evidence.moreError)}</p>
              <button
                type="button"
                className="flame-detail__more"
                onClick={needsTimelineRefresh(evidence.moreError) ? onRefresh : onLoadMore}
              >
                {needsTimelineRefresh(evidence.moreError) ? "Refresh timeline" : "Retry"}
              </button>
            </div>
          )}
          <EvidenceLimits />
        </div>
      )}
    </div>
  );
}

const ACTIVITY_STATUS = {
  active: {
    label: "Active",
    description: "activity observed in the last 10 minutes",
  },
  recent: {
    label: "Recently active",
    description: "activity observed more than 10 and up to 30 minutes ago",
  },
  inactive: {
    label: "Inactive",
    description: "no observed session evidence in the trailing 30 minutes",
  },
};

function PersonRail({ person, headingId, readMs, windowMinutes, dailyActivityId, dailyActivityOpen, onShowDailyActivity, rankBy }) {
  const status = getPersonActivityStatus(person, readMs);
  const { label, description } = ACTIVITY_STATUS[status];
  const seconds = sessionTimeSeconds(person);
  const sessionTime = formatDuration(seconds);
  const soloHour = assessSingleAgentHour(person.buckets);
  const sessionTimeLabel = `${sessionTime} estimated session time over ${formatWindowDuration(windowMinutes)}. Each session counted in a 10-minute bucket contributes 10 minutes.`;

  return (
    <header className="flame-person-rail">
      <div className="flame-person-copy">
        <div className="flame-person-heading">
          <h2 id={headingId} title={person.name}>{person.name}</h2>
          <span
            className={`flame-person-status flame-person-status--${status}`}
            role="img"
            aria-label={`${person.name}: ${label}; ${description}`}
            title={`${label} — ${description}`}
          />
        </div>
        <div className="flame-person-time-row">
          <p
            className="flame-person-active-time"
            aria-label={describeActiveTime(person.activeSeconds, windowMinutes)}
            title={describeActiveTime(person.activeSeconds, windowMinutes)}
          >
            {formatActiveTime(person.activeSeconds)}
          </p>
          {soloHour && (
            <span className="flame-solo-tag" title={describeSingleAgentHour(soloHour)}>Mostly solo</span>
          )}
        </div>
        {rankBy === "parallelism" && (
          <p className="flame-person-active-time">
            Avg parallelism · {formatParallelism(averageParallelism(seconds, person.activeSeconds))}
          </p>
        )}
        {rankBy === "observed-tokens" && (
          <p className="flame-person-active-time">
            Tokens · {formatObservedTokens(person.observedTokens)}
          </p>
        )}
        <button
          className="flame-person-active-time flame-daily-toggle"
          type="button"
          aria-label={`Daily activity for ${person.name}. ${sessionTimeLabel}`}
          aria-expanded={dailyActivityOpen}
          aria-controls={dailyActivityOpen ? dailyActivityId : undefined}
          onClick={onShowDailyActivity}
          title={sessionTimeLabel}
        >
          ≈{sessionTime} session time
        </button>
      </div>
    </header>
  );
}

const HourlyActivity = memo(function HourlyActivity({ buckets }) {
  if (buckets.length === 0) return null;
  const bucketsPerHour = 3_600_000 / BUCKET_MS;
  const hours = [];
  let occupied = 0;
  let totalSessions = 0;
  for (let index = 0; index < buckets.length; index += bucketsPerHour) {
    const interval = buckets.slice(index, index + bucketsPerHour);
    const active = interval.filter(({ activity }) => activity > 0).length;
    const sessions = interval.reduce((sum, point) => sum + point.activity, 0);
    occupied += active;
    totalSessions += sessions;
    hours.push({
      start: interval[0].startMs,
      end: interval.at(-1).endMs,
      active,
      parallelism: averageParallelism(sessions, active),
    });
  }
  const average = averageParallelism(totalSessions, occupied);
  const peak = Math.max(...hours.map(hour => hour.parallelism));
  const activeHours = hours.filter(({ active }) => active > 0).length;
  return (
    <figure className="flame-engagement">
      <figcaption>Observed activity by hour · local time</figcaption>
      <div
        className="flame-engagement-hours"
        role="img"
        aria-label={`Hourly active minutes, with activity in ${activeHours} of ${hours.length} hourly blocks`}
      >
        {hours.map(({ start, end, active }) => (
          <span
            key={start}
            className="flame-engagement-hour"
            title={`${formatTime(start)}–${formatTime(end)} · ${active * BUCKET_MS / 60_000}m active`}
            aria-hidden="true"
          >
            <span style={{ height: `${active / bucketsPerHour * 100}%` }} />
          </span>
        ))}
      </div>
      <div className="flame-parallelism-label">
        <span>Parallelism by hour</span>
        <strong>{occupied ? `${formatParallelism(average)} avg · ${peak.toFixed(1)}× hourly max` : "No activity"}</strong>
      </div>
      <div
        className="flame-engagement-hours flame-parallelism"
        role="img"
        aria-label={`Average sessions per active 10-minute bucket by hour: ${hours.map(({ start, parallelism }) =>
          `${formatTime(start)} ${parallelism ? parallelism.toFixed(1) + "×" : "inactive"}`
        ).join(", ")}`}
      >
        {hours.map(({ start, parallelism }) => (
          <span key={start} className="flame-engagement-hour" aria-hidden="true">
            <span style={{ height: peak ? `${parallelism / peak * 100}%` : "0%" }} />
          </span>
        ))}
      </div>
      <div className="flame-engagement-axis" aria-hidden="true">
        <span>{formatTime(hours[0].start)}</span>
        <span>{formatTime(hours[Math.floor(hours.length / 2)].start)}</span>
        <span>{formatTime(hours.at(-1).end)}</span>
      </div>
    </figure>
  );
});

function DailyActivity({ id, person, windowMinutes, anchor, bucket, rowIndex }) {
  const cardRef = useRef(null);
  const soloHour = assessSingleAgentHour(person.buckets);
  useLayoutEffect(() => {
    const place = () => {
      const card = cardRef.current;
      const { left, right, top, bottom } = anchor.getBoundingClientRect();
      const { width, height } = card.getBoundingClientRect();
      const gap = 8;
      const fitsBeside = right + width + gap * 2 <= window.innerWidth;
      const preferredTop = fitsBeside ? top
        : bottom + height + gap * 2 <= window.innerHeight ? bottom + gap : top - height - gap;
      card.style.left = `${clamp(fitsBeside ? right + gap : left, gap, window.innerWidth - width - gap)}px`;
      card.style.top = `${clamp(preferredTop, gap, window.innerHeight - height - gap)}px`;
    };
    place();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(place);
    observer?.observe(cardRef.current);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [anchor, rowIndex, person]);

  let multipleSessionSeconds = 0;
  let agentSeconds = 0;
  let subagentSeconds = 0;
  let unclassifiedSeconds = 0;
  const bucketSeconds = BUCKET_MS / 1000;
  for (const bucket of person.buckets) {
    if (bucket.activity > 1) multipleSessionSeconds += bucketSeconds;
    agentSeconds += bucket.agent * bucketSeconds;
    subagentSeconds += bucket.subagent * bucketSeconds;
    unclassifiedSeconds += bucket.unclassified * bucketSeconds;
  }

  return createPortal(
    <section ref={cardRef} className="flame-daily-activity" id={id} aria-label={`Daily activity breakdown for ${person.name}`}>
      <strong>{person.name}</strong>
      {soloHour && <p><strong>Mostly solo.</strong> {describeSingleAgentHour(soloHour)}</p>}
      {bucket && <BucketSummary point={bucket} />}
      <div className="flame-engagement-headline">
        <h3>Observed active hours</h3>
        <strong>{formatDuration(person.activeSeconds)}</strong>
        <span>Last {formatWindowDuration(windowMinutes)}</span>
      </div>
      <HourlyActivity buckets={person.buckets} />
      <div className="flame-daily-metrics">
        <div>
          <h4>Active time breakdown</h4>
          <dl>
            <dt>One observed session per bucket</dt>
            <dd>{formatDuration(person.activeSeconds - multipleSessionSeconds)}</dd>
            <dt>Multiple observed sessions per bucket</dt>
            <dd>{formatDuration(multipleSessionSeconds)}</dd>
          </dl>
        </div>
        <div>
          <h4>≈{formatDuration(sessionTimeSeconds(person))} session time</h4>
          <table className="flame-hover-roles" aria-label="Activity by session role">
            {bucket && (
              <thead><tr><th scope="col">Role</th><th scope="col">Bucket</th><th scope="col">Daily</th></tr></thead>
            )}
            <tbody>
              {[
                ["Agent", "agent", agentSeconds],
                ["Subagent", "subagent", subagentSeconds],
                ["Unclassified", "unclassified", unclassifiedSeconds],
              ].map(([label, role, seconds]) => (
                <tr key={role}>
                  <th scope="row">{label}</th>
                  {bucket && <td>{bucket[role]}</td>}
                  <td>{formatDuration(seconds)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
      <p>Each active 10-minute bucket counts once for active time and once per session for session time. Parallelism is sessions per active bucket. Exact overlap is unknown.</p>
    </section>,
    document.body,
  );
}

const PersonLane = memo(function PersonLane({
  person,
  peak,
  promptPeak,
  chartWidth,
  selectedIndex,
  onSelect,
  readMs,
  tooltipActive,
  onTooltipActivate,
  onTooltipDeactivate,
  windowMinutes,
  rankBy,
  dailyActivityId,
  dailyActivityOpen,
  onDailyActivityShow,
  onDailyActivityHide,
  onBucketChange,
}) {
  const laneRef = useRef(null);
  const rowRef = useRef(null);
  const [keyboardIndex, setKeyboardIndex] = useState(0);
  const rawId = useId();
  const id = rawId.replace(/[^a-zA-Z0-9_-]/g, "");
  const headingId = `flame-person-${id}`;
  const points = useMemo(
    () => person.buckets.map((point) => ({
      ...capActivityForDisplay(point, peak),
      promptMarker: point.prompts > 0 ? 0 : null,
    })),
    [person.buckets, peak],
  );
  const reportBucket = useCallback((index) => onBucketChange(person.id, index), [onBucketChange, person.id]);

  const select = (point) => {
    onSelect(person, point);
  };

  const handleClick = (event) => {
    const wrapper = laneRef.current?.querySelector(".recharts-wrapper");
    const bounds = wrapper?.getBoundingClientRect();
    if (!bounds || bounds.width <= 0 || !Number.isFinite(event.clientX)) return;
    const index = clamp(
      Math.floor(((event.clientX - bounds.left) / bounds.width) * points.length),
      0,
      points.length - 1,
    );
    setKeyboardIndex(index);
    select(points[index]);
  };

  const handleKeyDown = (event) => {
    if (event.key === "ArrowRight") {
      event.preventDefault();
      setKeyboardIndex((index) => Math.min(points.length - 1, index + 1));
      return;
    }
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      setKeyboardIndex((index) => Math.max(0, index - 1));
      return;
    }
    if (event.key === "Home") {
      event.preventDefault();
      setKeyboardIndex(0);
      return;
    }
    if (event.key === "End") {
      event.preventDefault();
      setKeyboardIndex(points.length - 1);
      return;
    }
    if (event.key === "Enter" || event.key === " " || event.key === "Spacebar") {
      event.preventDefault();
      select(points[keyboardIndex]);
    }
  };

  const handleBlur = (event) => {
    if (!event.currentTarget.contains(event.relatedTarget)) {
      onTooltipDeactivate(person.id);
      onDailyActivityHide(person.id, "focus");
    }
  };

  return (
    <section
      ref={rowRef}
      className="flame-person"
      aria-labelledby={headingId}
      data-selected={selectedIndex === undefined ? undefined : "true"}
      onPointerEnter={(event) => {
        if (event.pointerType !== "touch") onDailyActivityShow(person.id, rowRef.current, "hover");
      }}
      onPointerLeave={() => onDailyActivityHide(person.id, "hover")}
      onFocus={(event) => {
        if (event.target.closest(".flame-daily-toggle")) onDailyActivityShow(person.id, rowRef.current, "focus");
      }}
      onBlur={(event) => {
        if (event.target.closest(".flame-daily-toggle")) onDailyActivityHide(person.id, "focus");
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") onDailyActivityHide(person.id);
      }}
    >
      <PersonRail
        person={person}
        headingId={headingId}
        readMs={readMs}
        windowMinutes={windowMinutes}
        dailyActivityId={dailyActivityId}
        dailyActivityOpen={dailyActivityOpen}
        onShowDailyActivity={() => onDailyActivityShow(person.id, rowRef.current, "focus")}
        rankBy={rankBy}
      />
      <div
        ref={laneRef}
        className="flame-lane"
        style={{ width: chartWidth }}
        role="group"
        aria-label={`${person.name} activity timeline, ${points.length} ten-minute buckets`}
        data-bucket-count={points.length}
        data-selected-index={selectedIndex}
        onClick={handleClick}
        onMouseEnter={() => {
          onTooltipActivate(person.id);
          onDailyActivityShow(person.id, rowRef.current, "hover");
        }}
        onMouseLeave={(event) => {
          if (!event.currentTarget.contains(document.activeElement)) onTooltipDeactivate(person.id);
        }}
        onFocusCapture={() => {
          onTooltipActivate(person.id);
          onDailyActivityShow(person.id, rowRef.current, "focus");
        }}
        onBlurCapture={handleBlur}
        onKeyDown={handleKeyDown}
      >
        <ComposedChart
          accessibilityLayer
          width={chartWidth}
          height={LANE_HEIGHT}
          data={points}
          margin={{ top: 10, right: 0, bottom: 22, left: 0 }}
          aria-label={`${person.name} activity timeline`}
        >
          <XAxis dataKey="index" type="category" hide interval={0} />
          <YAxis yAxisId="activity" hide domain={[0, peak]} allowDataOverflow />
          <YAxis yAxisId="prompts" hide domain={[0, 1]} />
          <Tooltip
            active={tooltipActive ? undefined : false}
            content={<BucketHover onBucketChange={reportBucket} />}
            cursor={<BucketCursor bucketCount={points.length} />}
            isAnimationActive={false}
            wrapperStyle={{ display: "none" }}
          />
          <Bar
            yAxisId="activity"
            dataKey="chartAgent"
            name="Agent"
            stackId="activity"
            fill="var(--flame-agent)"
            isAnimationActive={false}
          >
            {points.map((point) => (
              <Cell
                key={point.index}
                fill={point.isCapped ? "var(--flame-capped)" : "var(--flame-agent)"}
              />
            ))}
          </Bar>
          <Bar
            yAxisId="activity"
            dataKey="chartSubagent"
            name="Subagent"
            stackId="activity"
            fill="var(--flame-subagent)"
            isAnimationActive={false}
          >
            {points.map((point) => (
              <Cell
                key={point.index}
                fill={point.isCapped ? "var(--flame-capped)" : "var(--flame-subagent)"}
              />
            ))}
          </Bar>
          <Bar
            yAxisId="activity"
            dataKey="chartUnclassified"
            name="Unclassified"
            stackId="activity"
            fill="var(--flame-unclassified)"
            isAnimationActive={false}
          >
            {points.map((point) => (
              <Cell
                key={point.index}
                fill={point.isCapped ? "var(--flame-capped)" : "var(--flame-unclassified)"}
              />
            ))}
          </Bar>
          <Line
            yAxisId="prompts"
            dataKey="promptMarker"
            name="Prompts"
            stroke="none"
            dot={<PromptStem personName={person.name} promptPeak={promptPeak} />}
            activeDot={false}
            connectNulls={false}
            isAnimationActive={false}
          />
        </ComposedChart>
      </div>
    </section>
  );
});

export function getAvailableChartWidth(scrollportClientWidth, railWidth) {
  return Math.max(1, scrollportClientWidth - railWidth);
}

function useSharedChartWidth(scrollportRef, requestedWidth) {
  const [measuredWidth, setMeasuredWidth] = useState(requestedWidth ?? 1);

  useLayoutEffect(() => {
    if (Number.isFinite(requestedWidth)) {
      setMeasuredWidth(requestedWidth);
      return undefined;
    }

    const scrollport = scrollportRef.current;
    if (!scrollport || typeof ResizeObserver === "undefined") return undefined;

    const update = () => {
      const rail = Number.parseFloat(
        getComputedStyle(scrollport).getPropertyValue("--flame-rail"),
      ) || 260;
      setMeasuredWidth(getAvailableChartWidth(scrollport.clientWidth, rail));
    };
    const observer = new ResizeObserver(update);
    observer.observe(scrollport);
    update();
    return () => observer.disconnect();
  }, [requestedWidth, scrollportRef]);

  return Math.max(1, measuredWidth);
}

export default function FlameGraph({
  data,
  chartWidth,
  stale = false,
  onRefresh,
  rankBy = DEFAULT_PERSON_RANK,
  showFullScale = false,
  timelineMeta,
}) {
  const peopleScrollRef = useRef(null);
  const inputStartRef = useRef(null);
  const pendingPaintRef = useRef(null);
  const interactionSequenceRef = useRef(0);
  const detailRef = useRef(null);
  const detailClosingRef = useRef(false);
  const workRequestRef = useRef(null);
  const [selection, setSelection] = useState(null);
  const [activeTooltipPersonId, setActiveTooltipPersonId] = useState(null);
  const [activityTriggers, setActivityTriggers] = useState({});
  const dailyActivity = activityTriggers[activityTriggers.latest] ??
    activityTriggers.focus ?? activityTriggers.hover;
  const [hoveredBucket, setHoveredBucket] = useState(null);
  const dailyActivityId = useId();
  const showDailyActivity = useCallback((personId, anchor, trigger) => {
    const target = { personId, anchor: anchor.firstElementChild };
    setActivityTriggers(current => ({ ...current, [trigger]: target, latest: trigger }));
  }, []);
  const hideDailyActivity = useCallback((personId, trigger) => {
    setActivityTriggers(current => {
      if (!trigger) return {};
      if (current[trigger]?.personId !== personId) return current;
      return { ...current, [trigger]: null };
    });
  }, []);
  const updateHoveredBucket = useCallback((personId, index) => {
    setHoveredBucket((current) => {
      if (index === null) return current?.personId === personId ? null : current;
      return current?.personId === personId && current.index === index ? current : { personId, index };
    });
  }, []);
  const [detailClosing, setDetailClosing] = useState(false);
  const [drawerView, setDrawerView] = useState({ screen: "overview" });
  const [showAdditionalWork, setShowAdditionalWork] = useState(false);
  const [intervalRevision, setIntervalRevision] = useState(0);
  const [workRevision, setWorkRevision] = useState(0);
  const [intervalEvidence, setIntervalEvidence] = useState({
    state: "idle", work: [], prompts: [], workIncomplete: false,
  });
  const [workEvidence, setWorkEvidence] = useState({
    state: "idle", items: [], nextCursor: null,
  });
  const width = useSharedChartWidth(peopleScrollRef, chartWidth);
  const typicalPeak = useMemo(() => getActivityDisplayScale(data.people), [data.people]);
  const fullPeak = Math.max(1, data.globalPeak ?? getGlobalPeak(data.people));
  const peak = showFullScale ? fullPeak : typicalPeak;
  const promptPeak = data.people.reduce(
    (peoplePeak, person) => person.buckets.reduce(
      (personPeak, { prompts }) => Math.max(personPeak, prompts),
      peoplePeak,
    ),
    1,
  );
  const bucketCount = data.bucketCount ?? data.people[0]?.buckets.length ?? BUCKET_COUNT;
  const windowMinutes = data.windowMinutes ?? bucketCount * BUCKET_MS / (60 * 1000);
  const windowLabel = formatWindowDuration(windowMinutes);
  const ticks = data.axisTicks ?? createTimeAxisTicks(data.startMs, bucketCount);
  const endMs = data.startMs + bucketCount * BUCKET_MS;
  const rankedPeople = useMemo(
    () => rankPeople(data.people, rankBy),
    [data.people, rankBy],
  );
  const dailyPerson = dailyActivity && data.people.find(({ id }) => id === dailyActivity.personId);
  const dailyBucket = dailyPerson && hoveredBucket?.personId === dailyPerson.id
    ? dailyPerson.buckets[hoveredBucket.index] : null;
  const selectedPerson = selection
    ? data.people.find(({ id }) => id === selection.personId)
    : null;
  const selectedPoint = selectedPerson
    ? selectedPerson.buckets.find(({ startMs }) => startMs === selection.startMs)
    : null;
  const selectionKey = selectedPerson && selectedPoint
    ? `${selectedPerson.id}:${selectedPoint.startMs}`
    : null;

  const previewWork = selectedPerson?.overviews?.[selectedPoint?.index] ?? null;
  const currentInterval = intervalEvidence.requestKey === selectionKey && intervalEvidence.snapshot === data.snapshot
    ? intervalEvidence : null;
  const displayIntervalEvidence = previewWork === null
    ? (currentInterval ?? { state: "loading", work: [], prompts: [], workIncomplete: false })
    : currentInterval?.state === "ready" && overviewMatchesEvidence(previewWork, currentInterval.work)
      ? currentInterval
      : { state: "ready", work: currentInterval?.state === "ready" || currentInterval?.reason?.endsWith("_request_not_found")
          ? previewWork.map(row => ({ ...row, summary: null })) : previewWork,
        prompts: [], workIncomplete: false,
        enrichment: currentInterval?.state === "error" ? "error"
          : currentInterval?.state === "ready" ? "mismatch" : "loading",
        reason: currentInterval?.reason };

  useLayoutEffect(() => {
    const pending = pendingPaintRef.current;
    const detail = detailRef.current;
    if (!detail || !pending || drawerView.screen !== "overview" ||
        pending.key !== selectionKey || pending.snapshot !== data.snapshot ||
        displayIntervalEvidence.state !== "ready") return undefined;
    delete detail.dataset.sessionRowsPaintMs;
    // Double RAF measures an upper bound on the first paint of useful rows.
    // DOM-only numeric markers allow browser benchmarks without logging content.
    let secondFrame;
    const firstFrame = requestAnimationFrame(() => {
      secondFrame = requestAnimationFrame(() => {
        if (pendingPaintRef.current !== pending) return;
        detail.dataset.sessionRowsPaintMs = (performance.now() - pending.started).toFixed(2);
        detail.dataset.sessionRowsSource = previewWork === null ? "interval" : "timeline";
        pendingPaintRef.current = null;
      });
    });
    return () => { cancelAnimationFrame(firstFrame); if (secondFrame !== undefined) cancelAnimationFrame(secondFrame); };
  }, [selection, selectionKey, data.snapshot, drawerView.screen, displayIntervalEvidence.state, displayIntervalEvidence.work]);

  const beginCloseDetail = useCallback(() => {
    if (!selection || detailClosingRef.current) return;
    detailClosingRef.current = true;
    workRequestRef.current?.abort();
    setDetailClosing(true);
  }, [selection]);

  const finalizeCloseDetail = useCallback(() => {
    if (!detailClosingRef.current) return;
    detailClosingRef.current = false;
    setDetailClosing(false);
    setSelection(null);
    setDrawerView({ screen: "overview" });
    requestAnimationFrame(() => peopleScrollRef.current?.focus());
  }, []);

  const handleDetailAnimationEnd = (event) => {
    if (event.target === event.currentTarget) finalizeCloseDetail();
  };

  useEffect(() => {
    if (selection && (!selectedPerson || !selectedPoint)) {
      detailClosingRef.current = false;
      workRequestRef.current?.abort();
      setDetailClosing(false);
      setDrawerView({ screen: "overview" });
      setSelection(null);
    }
  }, [selection, selectedPerson, selectedPoint]);

  useEffect(() => {
    if (!selectedPoint) return undefined;
    detailRef.current?.focus();
    const closeOnEscape = (event) => {
      if (event.key === "Escape") beginCloseDetail();
    };
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [beginCloseDetail, selectionKey]);

  useEffect(() => {
    if (!selectedPerson || !selectedPoint) {
      setIntervalEvidence({
        state: "idle", work: [], prompts: [], workIncomplete: false,
      });
      return undefined;
    }

    const controller = new AbortController();
    setIntervalEvidence({
      state: "loading", work: [], prompts: [], workIncomplete: false,
      requestKey: selectionKey, snapshot: data.snapshot,
    });
    const query = new URLSearchParams({
      personId: selectedPerson.id,
      start: new Date(selectedPoint.startMs).toISOString(),
      snapshot: data.snapshot,
    });
    fetch(`/api/flame/interval?${query}`, {
      headers: { Accept: "application/json" },
      cache: "no-store",
      signal: controller.signal,
    })
      .then(async (response) => {
        if (!response.ok) throw await apiFailure(response, `flame_interval_http_${response.status}`);
        return response.json();
      })
      .then((value) => {
        if (controller.signal.aborted) return;
        const evidence = adaptIntervalEvidence(value, {
          personId: selectedPerson.id,
          startMs: selectedPoint.startMs,
          snapshot: data.snapshot,
          promptCount: selectedPoint.prompts,
        });
        if (evidence.work.length > selectedPoint.activity) {
          throw new Error("Work evidence count does not match the timeline snapshot");
        }
        setIntervalEvidence({
          state: "ready",
          requestKey: selectionKey, snapshot: data.snapshot,
          ...evidence,
          workIncomplete: evidence.work.length < selectedPoint.activity,
        });
      })
      .catch((error) => {
        if (!controller.signal.aborted) {
          setIntervalEvidence({
            state: "error", work: [], prompts: [], workIncomplete: false,
            requestKey: selectionKey, snapshot: data.snapshot,
            reason: evidenceFailureReason(error),
          });
        }
      });
    return () => controller.abort();
  }, [data.snapshot, intervalRevision, selectedPerson?.id, selectedPoint?.startMs]);

  useEffect(() => {
    if (!selectedPerson || !selectedPoint || drawerView.screen !== "work") {
      workRequestRef.current?.abort();
      setWorkEvidence({ state: "idle", items: [], nextCursor: null });
      return undefined;
    }

    const controller = new AbortController();
    workRequestRef.current?.abort();
    workRequestRef.current = controller;
    setWorkEvidence({ state: "loading", items: [], nextCursor: null });
    const query = new URLSearchParams({
      personId: selectedPerson.id,
      start: new Date(selectedPoint.startMs).toISOString(),
      snapshot: data.snapshot,
      sessionId: drawerView.sessionId,
      role: drawerView.role,
    });
    fetch(`/api/flame/work?${query}`, {
      headers: { Accept: "application/json" },
      cache: "no-store",
      signal: controller.signal,
    })
      .then(async (response) => {
        if (!response.ok) throw await apiFailure(response, `flame_work_http_${response.status}`);
        return response.json();
      })
      .then((value) => {
        if (controller.signal.aborted) return;
        const evidence = adaptWorkEvidence(value, {
          personId: selectedPerson.id,
          startMs: selectedPoint.startMs,
          snapshot: data.snapshot,
          workId: drawerView.workId,
          sessionId: drawerView.sessionId,
          role: drawerView.role,
        });
        setWorkEvidence({ state: "ready", ...evidence, loadingMore: false, moreError: false });
      })
      .catch((error) => {
        if (!controller.signal.aborted) {
          setWorkEvidence({
            state: "error", items: [], nextCursor: null,
            reason: evidenceFailureReason(error),
          });
        }
      });
    return () => controller.abort();
  }, [
    data.snapshot,
    drawerView.role,
    drawerView.screen,
    drawerView.sessionId,
    drawerView.workId,
    selectedPerson?.id,
    selectedPoint?.startMs,
    workRevision,
  ]);

  const selectInterval = useCallback((person, point) => {
    pendingPaintRef.current = { key: `${person.id}:${point.startMs}`, snapshot: data.snapshot,
      started: inputStartRef.current ?? performance.now() };
    inputStartRef.current = null;
    interactionSequenceRef.current++;
    detailClosingRef.current = false;
    setDetailClosing(false);
    setShowAdditionalWork(false);
    setDrawerView({ screen: "overview" });
    setSelection({ personId: person.id, startMs: point.startMs });
  }, [data.snapshot]);

  const deactivateTooltip = useCallback((personId) => {
    setActiveTooltipPersonId((activePersonId) => (
      activePersonId === personId ? null : activePersonId
    ));
    updateHoveredBucket(personId, null);
  }, [updateHoveredBucket]);

  const openWork = (work) => {
    setDrawerView({
      screen: "work",
      workId: work.id,
      sessionId: work.sessionId,
      role: work.role,
      firstAtMs: work.firstAtMs,
      lastAtMs: work.lastAtMs,
      eventCount: work.eventCount,
      transition: "forward",
    });
  };

  const selectedWorkPullRequest = drawerView.screen === "work" &&
      intervalEvidence.state === "ready" && intervalEvidence.snapshot === data.snapshot
    ? intervalEvidence.work.find((work) => work.id === drawerView.workId)
      ?.pullRequest ?? null
    : null;

  const backToOverview = () => {
    setDrawerView({ screen: "overview", transition: "back" });
  };

  const refreshIntervalTimeline = () => {
    if (onRefresh) onRefresh();
    else setIntervalRevision((revision) => revision + 1);
  };

  const refreshWorkTimeline = () => {
    const reason = workEvidence.reason || workEvidence.moreError;
    if (reason?.endsWith("_request_not_found")) backToOverview();
    if (onRefresh) onRefresh();
    else setWorkRevision((revision) => revision + 1);
  };

  const loadMoreWork = async () => {
    if (drawerView.screen !== "work" || workEvidence.state !== "ready" ||
        !workEvidence.nextCursor || workEvidence.loadingMore || !selectedPerson || !selectedPoint) return;
    const controller = new AbortController();
    workRequestRef.current?.abort();
    workRequestRef.current = controller;
    setWorkEvidence((current) => ({ ...current, loadingMore: true, moreError: false }));
    const query = new URLSearchParams({
      personId: selectedPerson.id,
      start: new Date(selectedPoint.startMs).toISOString(),
      snapshot: data.snapshot,
      sessionId: drawerView.sessionId,
      role: drawerView.role,
      cursor: workEvidence.nextCursor,
    });
    try {
      const response = await fetch(`/api/flame/work?${query}`, {
        headers: { Accept: "application/json" }, cache: "no-store", signal: controller.signal,
      });
      if (!response.ok) throw await apiFailure(response, `flame_work_http_${response.status}`);
      const page = adaptWorkEvidence(await response.json(), {
        personId: selectedPerson.id,
        startMs: selectedPoint.startMs,
        snapshot: data.snapshot,
        workId: drawerView.workId,
        sessionId: drawerView.sessionId,
        role: drawerView.role,
      });
      const existingIds = new Set(workEvidence.items.map(({ id }) => id));
      if (page.items.some(({ id }) => existingIds.has(id)) ||
          (page.items[0] && workEvidence.items.at(-1) &&
            page.items[0].atMs < workEvidence.items.at(-1).atMs)) {
        throw new Error("Work evidence pages overlap or are out of order");
      }
      setWorkEvidence((current) => ({
        ...current,
        items: [...current.items, ...page.items],
        nextCursor: page.nextCursor,
        loadingMore: false,
        moreError: false,
      }));
    } catch (error) {
      if (!controller.signal.aborted) {
        setWorkEvidence((current) => ({
          ...current,
          loadingMore: false,
          moreError: evidenceFailureReason(error),
        }));
      }
    }
  };
  return (
    <section
      className="flame-graph"
      data-state={stale ? "stale" : "current"}
      aria-label={`Code activity over the last ${windowLabel}`}
    >
      <div className="flame-meta-row">
        <div className="flame-meta-rail">{timelineMeta}</div>
        <div
          className="flame-time-axis"
          style={{ width }}
          aria-label={`Time from ${formatTime(data.startMs)} to ${formatTime(endMs)}`}
        >
          {ticks.map((tick, index) => {
            const at = typeof tick === "number" ? tick : (tick.atMs ?? tick.value ?? tick.startMs);
            return (
              <time
                key={at}
                dateTime={new Date(at).toISOString()}
                style={{ left: `${(index / (ticks.length - 1)) * 100}%` }}
              >
                {formatTime(at)}
              </time>
            );
          })}
        </div>
      </div>
      <div
        ref={peopleScrollRef}
        className="flame-people-scroll"
        onPointerDownCapture={() => { inputStartRef.current = performance.now(); }}
        onKeyDownCapture={event => { if (["Enter", " ", "Spacebar"].includes(event.key)) inputStartRef.current = performance.now(); }}
        role="region"
        aria-label={`People activity timelines, ${data.people.length} people`}
        tabIndex={0}
      >
        {rankedPeople.map((person) => (
          <PersonLane
            key={person.id}
            person={person}
            peak={peak}
            promptPeak={promptPeak}
            chartWidth={width}
            readMs={data.recencyReadMs ?? data.readMs}
            windowMinutes={windowMinutes}
            rankBy={rankBy}
            dailyActivityId={dailyActivityId}
            dailyActivityOpen={dailyPerson?.id === person.id}
            onDailyActivityShow={showDailyActivity}
            onDailyActivityHide={hideDailyActivity}
            onBucketChange={updateHoveredBucket}
            selectedIndex={selectedPerson?.id === person.id ? selectedPoint?.index : undefined}
            onSelect={selectInterval}
            tooltipActive={activeTooltipPersonId === person.id}
            onTooltipActivate={setActiveTooltipPersonId}
            onTooltipDeactivate={deactivateTooltip}
          />
        ))}
      </div>
      {dailyPerson && (
        <DailyActivity
          id={dailyActivityId}
          person={dailyPerson}
          windowMinutes={windowMinutes}
          anchor={dailyActivity.anchor}
          rowIndex={rankedPeople.indexOf(dailyPerson)}
          bucket={dailyBucket ? capActivityForDisplay(dailyBucket, peak) : null}
        />
      )}
      {selectedPerson && selectedPoint && (
        <aside
          ref={detailRef}
          data-click-sequence={interactionSequenceRef.current}
          className={`flame-detail${detailClosing ? " flame-detail--closing" : ""}`}
          aria-busy={drawerView.screen === "work"
            ? workEvidence.state === "loading" || workEvidence.loadingMore === true
            : displayIntervalEvidence.state === "loading"}
          aria-labelledby={drawerView.screen === "work"
            ? `flame-work-${drawerView.workId.replace(/[^a-zA-Z0-9_-]/g, "")}`
            : `flame-detail-${selectedPerson.id.replace(/[^a-zA-Z0-9_-]/g, "")}`}
          onAnimationEnd={handleDetailAnimationEnd}
          tabIndex={-1}
        >
          {drawerView.screen === "work" ? (
            <WorkDetail
              work={drawerView}
              pullRequest={selectedWorkPullRequest}
              evidence={workEvidence}
              stale={stale}
              closing={detailClosing}
              onBack={backToOverview}
              onClose={beginCloseDetail}
              onRetry={() => setWorkRevision((revision) => revision + 1)}
              onRefresh={refreshWorkTimeline}
              onLoadMore={loadMoreWork}
            />
          ) : (
            <IntervalOverview
              key={`${selectedPerson.id}:${selectedPoint.startMs}`}
              person={selectedPerson}
              point={selectedPoint}
              transition={drawerView.transition}
              evidence={displayIntervalEvidence}
              stale={stale}
              closing={detailClosing}
              onClose={beginCloseDetail}
              onRetry={() => setIntervalRevision((revision) => revision + 1)}
              onRefresh={refreshIntervalTimeline}
              onOpenWork={openWork}
              showAdditionalWork={showAdditionalWork}
              onToggleAdditionalWork={() => setShowAdditionalWork((shown) => !shown)}
            />
          )}
        </aside>
      )}
    </section>
  );
}
