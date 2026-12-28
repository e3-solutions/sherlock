import { dashboardApiPath, dashboardHistoryPath, dashboardPath } from "./dashboard-paths.js";
import { useCallback, useEffect, useRef, useState } from "react";

import bonaparteLogo from "./assets/bonaparte-logo.png";
import DailyHistory from "./DailyHistory.jsx";
import { formatTokenWindow, useObservedTokens } from "./observed-tokens.js";
import FlameGraph, {
  DEFAULT_PERSON_RANK,
  getActivityDisplayScale,
  PERSON_RANK_OPTIONS,
} from "./FlameGraph.jsx";
import {
  adaptFlameFreshness,
  adaptFlamePayload,
  BUCKET_MS,
  getGlobalPeak,
  mergeFlameFreshness,
} from "./flame-data.js";

const REFRESH_OFFSET_MS = 90 * 1000;
const RETRY_MS = 60 * 1000;
const FRESHNESS_POLL_MS = 60 * 1000;

function nextRefreshDelay(now) {
  const boundary = Math.floor(now / BUCKET_MS) * BUCKET_MS;
  const candidate = boundary + REFRESH_OFFSET_MS;
  return Math.max(1000, (candidate > now ? candidate : candidate + BUCKET_MS) - now);
}

function expectedTimelineEnd(now) {
  return Math.floor((now - REFRESH_OFFSET_MS) / BUCKET_MS) * BUCKET_MS;
}

function readAge(readMs, now) {
  const elapsed = Math.max(0, now - readMs);
  if (elapsed < 60 * 1000) return "just now";
  if (elapsed < 60 * 60 * 1000) return `${Math.floor(elapsed / 60_000)}m ago`;
  return `${Math.floor(elapsed / (60 * 60 * 1000))}h ago`;
}

function timelineFreshness(data, now) {
  const end = data.startMs + 24 * 60 * 60 * 1000;
  const through = new Intl.DateTimeFormat(undefined, {
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  }).format(end);
  return {
    delayed: end < expectedTimelineEnd(now) || (
      end === expectedTimelineEnd(now) && data.readMs < end + REFRESH_OFFSET_MS
    ),
    label: `Through ${through} · read ${readAge(data.readMs, now)}`,
  };
}

function LiveTimeline({ tokens }) {
  const [data, setData] = useState(null);
  const [state, setState] = useState("loading");
  const [message, setMessage] = useState("");
  const [freshnessState, setFreshnessState] = useState("loading");
  const [rankBy, setRankBy] = useState(DEFAULT_PERSON_RANK);
  const tokenRank = rankBy === "observed-tokens";
  const tokenResult = useObservedTokens(tokenRank);
  const [showFullScale, setShowFullScale] = useState(false);
  const lastGoodRef = useRef(null);
  const timerRef = useRef(null);
  const requestRef = useRef(null);
  const freshnessRef = useRef(null);
  const freshnessTimerRef = useRef(null);
  const freshnessRequestRef = useRef(null);
  const mountedRef = useRef(false);

  const load = useCallback(async ({ refresh = "" } = {}) => {
    window.clearTimeout(timerRef.current);
    requestRef.current?.abort();

    const controller = new AbortController();
    requestRef.current = controller;

    try {
      const response = await fetch(dashboardApiPath(refresh ? `flame?refresh=${refresh}` : "flame"), {
        headers: { Accept: "application/json" },
        cache: "no-store",
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new Error(`Flame request failed with HTTP ${response.status}`);
      }

      const timeline = adaptFlamePayload(await response.json());
      if (!mountedRef.current || controller.signal.aborted) return;

      let nextData = timeline;
      if (freshnessRef.current) {
        try {
          nextData = mergeFlameFreshness(timeline, freshnessRef.current);
        } catch {
          freshnessRef.current = null;
          setFreshnessState("stale");
        }
      }
      lastGoodRef.current = nextData;
      setData(nextData);
      setMessage("");
      const delayed = timelineFreshness(nextData, Date.now()).delayed;
      setState(delayed ? "delayed" : "ready");
      timerRef.current = window.setTimeout(
        () => load({ refresh: "wait" }),
        delayed ? RETRY_MS : nextRefreshDelay(Date.now()),
      );
    } catch (error) {
      if (!mountedRef.current || controller.signal.aborted) return;

      const detail = error instanceof Error ? error.message : "Unknown error";
      setMessage(detail);
      if (lastGoodRef.current) {
        setState("stale");
      } else {
        setState("error");
      }
      timerRef.current = window.setTimeout(
        () => load({ refresh: refresh === "force" ? "force" : "wait" }),
        RETRY_MS,
      );
    } finally {
      if (requestRef.current === controller) requestRef.current = null;
    }
  }, []);

  const loadFreshness = useCallback(async () => {
    window.clearTimeout(freshnessTimerRef.current);
    freshnessRequestRef.current?.abort();
    const controller = new AbortController();
    freshnessRequestRef.current = controller;
    try {
      const response = await fetch(dashboardApiPath("flame/freshness?refresh=wait"), {
        headers: { Accept: "application/json" },
        cache: "no-store",
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new Error(`Freshness request failed with HTTP ${response.status}`);
      }
      const freshness = adaptFlameFreshness(await response.json());
      if (!mountedRef.current || controller.signal.aborted) return;
      if (!lastGoodRef.current) {
        freshnessRef.current = freshness;
        setFreshnessState(freshness.delayed ? "delayed" : "ready");
        return;
      }
      const nextData = mergeFlameFreshness(lastGoodRef.current, freshness);
      freshnessRef.current = freshness;
      lastGoodRef.current = nextData;
      setData(nextData);
      setFreshnessState(freshness.delayed ? "delayed" : "ready");
    } catch {
      if (mountedRef.current && !controller.signal.aborted) setFreshnessState("stale");
    } finally {
      if (freshnessRequestRef.current === controller) freshnessRequestRef.current = null;
      if (mountedRef.current) {
        freshnessTimerRef.current = window.setTimeout(loadFreshness, FRESHNESS_POLL_MS);
      }
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    load();
    freshnessTimerRef.current = window.setTimeout(loadFreshness, 1000);
    return () => {
      mountedRef.current = false;
      window.clearTimeout(timerRef.current);
      requestRef.current?.abort();
      window.clearTimeout(freshnessTimerRef.current);
      freshnessRequestRef.current?.abort();
    };
  }, [load, loadFreshness]);

  if (!data && state === "loading") {
    return (
      <>
        <PortalHeader tokens={tokens} rankBy={rankBy} onRankChange={setRankBy} />
        <div className="load-state" role="status">Loading timeline</div>
      </>
    );
  }

  if (!data) {
    return (
      <>
        <PortalHeader tokens={tokens} rankBy={rankBy} onRankChange={setRankBy} />
        <div className="load-state" role="alert">
          <span>Timeline unavailable</span>
          <button type="button" onClick={load}>Retry</button>
        </div>
      </>
    );
  }

  const liveProblem = freshnessState === "delayed" || freshnessState === "stale";
  const hasOutliers = Math.max(1, data.globalPeak ?? getGlobalPeak(data.people))
    > getActivityDisplayScale(data.people);
  const tokenSnapshot = tokenResult?.snapshot;
  const graphData = tokenSnapshot ? {
    ...data,
    people: data.people.map((person) => ({ ...person, observedTokens: tokenSnapshot.people[person.id] })),
  } : data;

  return (
    <>
      <PortalHeader
        tokens={tokens}
        rankBy={rankBy}
        onRankChange={setRankBy}
        showScaleToggle={hasOutliers}
        showFullScale={showFullScale}
        onScaleToggle={() => setShowFullScale((current) => !current)}
      />
      {liveProblem && (
        <p className="refresh-warning" role="status">
          {freshnessState === "delayed"
            ? "Live telemetry is delayed. Recent activity may arrive late."
            : "Live telemetry freshness is unavailable. Showing the last successful data."}
        </p>
      )}
      {tokenRank && (
        <p className="daily-history-note" role="status">
          {tokenSnapshot ? `Observed tokens · ${formatTokenWindow(tokenSnapshot)} · Imported snapshot`
            : tokenResult ? "Token usage is unavailable for this preview." : "Loading observed tokens…"}
        </p>
      )}
      <FlameGraph
        data={graphData}
        rankBy={rankBy}
        showFullScale={showFullScale}
        stale={state === "stale" || state === "delayed" || liveProblem}
        onRefresh={() => load({ refresh: "force" })}
        timelineMeta={(
          <TimelineFreshness data={data} state={state} message={message} />
        )}
      />
    </>
  );
}

export default function App({ capabilities = {} }) {
  const history = window.location.pathname === dashboardHistoryPath;
  if (!capabilities.history) {
    return history ? <p>History is unavailable. <a href={dashboardPath}>Return to live timeline</a></p>
      : <LiveTimeline tokens={false} />;
  }
  return (
    <>
      <nav className="dashboard-views" aria-label="Dashboard views">
        <a href={dashboardPath} aria-current={history ? undefined : "page"}>Live timeline</a>
        <a href={dashboardHistoryPath} aria-current={history ? "page" : undefined}>History</a>
      </nav>
      {history ? <DailyHistory tokens={capabilities.tokens} /> : <LiveTimeline tokens={capabilities.tokens} />}
    </>
  );
}

function TimelineFreshness({ data, state, message }) {
  const [clock, setClock] = useState(() => Date.now());

  useEffect(() => setClock(Date.now()), [data.startMs, data.readMs]);

  useEffect(() => {
    const ageTimer = window.setInterval(() => setClock(Date.now()), 60 * 1000);
    return () => window.clearInterval(ageTimer);
  }, []);

  const freshness = timelineFreshness(data, clock);
  const delayed = state === "delayed" || freshness.delayed;
  const refreshProblem = state === "stale" || delayed;

  return (
    <>
      {refreshProblem && (
        <span className="visually-hidden" role="status">
          {state === "stale" ? "Timeline refresh failed." : "Timeline update delayed."}
        </span>
      )}
      <p className={`timeline-read${refreshProblem ? " timeline-read--delayed" : ""}`}>
        {state === "stale" ? "Refresh failed. " : delayed ? "Update delayed. " : ""}
        {freshness.label}
        {state === "stale" && <span className="visually-hidden"> {message}</span>}
      </p>
    </>
  );
}

function PortalHeader({ tokens, rankBy, onRankChange, showScaleToggle, showFullScale, onScaleToggle }) {
  return (
    <header className="portal-header">
      <div className="portal-header__top">
        <div className="portal-header__brand">
          <img
            className="portal-header__logo"
            src={bonaparteLogo}
            alt=""
            aria-hidden="true"
          />
          <h1>Bonaparte</h1>
        </div>
        {showScaleToggle && (
          <button
            className="flame-scale-toggle"
            type="button"
            aria-pressed={showFullScale}
            onClick={onScaleToggle}
          >
            {showFullScale ? "Fit typical activity" : "Show full scale"}
          </button>
        )}
      </div>
      <aside className="portal-header__legend" aria-label="Timeline legend">
        <SemanticLegend
          tokens={tokens}
          rankBy={rankBy}
          onRankChange={onRankChange}
          showCappedKey={showScaleToggle && !showFullScale}
        />
      </aside>
    </header>
  );
}

function SemanticLegend({ tokens, rankBy, onRankChange, showCappedKey }) {
  return (
    <div className="flame-legends">
      <ul className="flame-status-legend" aria-label="Activity recency legend">
        <li aria-label="Green: activity 10 minutes ago or less">
          <i className="flame-status-key flame-person-status--active" aria-hidden="true" />
          ≤10m
        </li>
        <li aria-label="Yellow: activity more than 10 and up to 30 minutes ago">
          <i className="flame-status-key flame-person-status--recent" aria-hidden="true" />
          &gt;10m–≤30m
        </li>
        <li aria-label="Red: activity more than 30 minutes ago or no activity">
          <i className="flame-status-key flame-person-status--inactive" aria-hidden="true" />
          &gt;30m / none
        </li>
      </ul>
      <label className="flame-rank-selector">
        <span>Rank by</span>
        <select className="rank-select" value={rankBy} onChange={(event) => onRankChange(event.target.value)}>
          {PERSON_RANK_OPTIONS.filter(option => tokens || option.value !== "observed-tokens").map((option) => (
            <option key={option.value} value={option.value}>{option.label}</option>
          ))}
        </select>
      </label>
      <ul className="flame-legend" aria-label="Activity legend">
        <li><i className="flame-key flame-key--agent" aria-hidden="true" />Agent</li>
        <li><i className="flame-key flame-key--subagent" aria-hidden="true" />Subagent</li>
        <li><i className="flame-key flame-key--unclassified" aria-hidden="true" />Unclassified</li>
        <li><i className="flame-key flame-key--prompt" aria-hidden="true" />Prompts</li>
        {showCappedKey && (
          <li><i className="flame-key flame-key--capped" aria-hidden="true" />Shortened bar</li>
        )}
      </ul>
    </div>
  );
}

export { expectedTimelineEnd, nextRefreshDelay, timelineFreshness };
