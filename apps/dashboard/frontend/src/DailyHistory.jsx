import { averageParallelism, formatParallelism } from "./parallelism.js";
import { useEffect, useState } from "react";
import { compareSoloAgentDay } from "../../src/shared/single-agent-window.js";
import { formatObservedTokens, formatTokenWindow, useObservedTokens } from "./observed-tokens.js";

function formatMinutes(minutes) {
  const hours = Math.floor(minutes / 60);
  return [hours && `${hours}h`, minutes % 60 && `${minutes % 60}m`].filter(Boolean).join(" ") || "0m";
}

function formatChange(minutes) {
  return `${minutes < 0 ? "−" : minutes > 0 ? "+" : ""}${formatMinutes(Math.abs(minutes))}`;
}

function parallelism(person) {
  return averageParallelism(person.sessionMinutes, person.activeMinutes);
}

const historyColumns = [
  { key: "person", label: "Person", description: "Person on the Bonaparte roster for this report." },
  {
    key: "parallelism", label: "Average parallelism", detail: "Sessions per active bucket",
    description: "Estimated session time divided by observed active time. Idle buckets are excluded. Exact overlap is unknown.",
  },
  {
    key: "active", label: "Observed active time", detail: "All occupied buckets",
    description: "Adds 10 minutes for each bucket with at least one observed session, regardless of how many sessions appear in it.",
  },
  {
    key: "multiple", label: "Multi-session time", detail: "Subset of active time",
    description: "Adds 10 minutes for each bucket with two or more observed sessions. Those minutes are already included in observed active time. Exact overlap within the bucket is unknown.",
  },
  {
    key: "session", label: "Estimated session time", detail: "Counts each session",
    description: "Adds 10 minutes per observed session in each bucket. Three sessions in one bucket contribute 30 session-minutes.",
  },
  { key: "agent", label: "Agent time", description: "The share of estimated session time attributed to primary agent sessions." },
  { key: "subagent", label: "Subagent time", description: "The share of estimated session time attributed to worker or child agent sessions." },
  { key: "unclassified", label: "Unclassified time", description: "The share of estimated session time for sessions whose role could not be determined." },
  { key: "prompts", label: "Prompts", description: "Count of observed human prompts submitted during the captured part of the day." },
];

const tokenColumn = {
  key: "tokens", label: "Observed tokens",
  description: "Measured token usage summed across providers for the displayed snapshot window. Partial totals can omit usage.",
};

const digestColumns = [
  { key: "solo", label: "Solo-agent time", description: "Minutes in buckets with one observed Agent, no parallel sessions, and no automated run." },
  { key: "peak", label: "Peak sessions", description: "Highest number of observed sessions in one ten-minute bucket during this report." },
];

function HistoryTable({ report, rank, setRank, tokens }) {
  const [help, setHelp] = useState(null);
  const tokenRank = rank === "observedTokens";
  const tokenResult = useObservedTokens(tokenRank, report.date);
  const tokenSnapshot = tokenResult?.snapshot;
  const columns = [...historyColumns,
    ...(rank === "soloAgentMinutes" ? digestColumns : []), ...(tokenRank ? [tokenColumn] : [])];
  const tokenCount = (person) => tokenSnapshot?.people[person.id]?.knownTokens ?? -1;
  const people = [...report.people].sort(rank === "soloAgentMinutes" ? compareSoloAgentDay : (a, b) => (
    rank === "parallelism" ? parallelism(b) - parallelism(a) :
    tokenRank ? tokenCount(b) - tokenCount(a) : b[rank] - a[rank]
  ));
  return (
    <>
      <label className="daily-history-rank">
        Rank by
        <select className="rank-select" value={rank} onChange={(event) => {
          setRank(event.target.value);
          setHelp(null);
        }}>
          <option value="sessionMinutes">Work volume</option>
          <option value="parallelism">Average parallelism</option>
          <option value="soloAgentMinutes">Solo-agent time</option>
          {tokens && <option value="observedTokens">Observed tokens</option>}
          <option value="activeMinutes">Observed active hours</option>
          <option value="multipleSessionMinutes">Multi-session time</option>
          <option value="prompts">Prompts</option>
        </select>
      </label>
      {tokenRank && (
        <p className="daily-history-note" role="status">
          {tokenSnapshot ? `Observed tokens · ${formatTokenWindow(tokenSnapshot)} · Imported snapshot`
            : tokenResult ? "Token usage is unavailable for this date." : "Loading observed tokens…"}
        </p>
      )}
      <div className="daily-column-help" id="daily-column-help">
        <strong>{help?.label ?? "How time is counted"}</strong>
        <p>{help?.description ?? "In one 10-minute bucket with three observed sessions, active time is 10m, multi-session time is 10m, and estimated session time is 30m."}</p>
      </div>
      <div className="daily-history-table" role="region" aria-label="Scrollable activity table" tabIndex={0}>
        <table>
          <caption className="visually-hidden">Activity by person for {report.date} UTC</caption>
          <thead><tr>
            {columns.map((column) => (
              <th scope="col" key={column.key}>
                <button
                  type="button"
                  className="daily-column-label"
                  aria-controls="daily-column-help"
                  aria-describedby={`daily-column-${column.key}`}
                  data-selected={help?.key === column.key || undefined}
                  onMouseEnter={() => setHelp(column)}
                  onFocus={() => setHelp(column)}
                  onClick={() => setHelp(column)}
                >
                  <span>{column.label}</span>
                  <span className="daily-column-info" aria-hidden="true">?</span>
                </button>
                {column.detail && <small className="daily-column-detail">{column.detail}</small>}
                <span id={`daily-column-${column.key}`} hidden>{column.description}</span>
              </th>
            ))}
          </tr></thead>
          <tbody>
            {people.map((person) => (
              <tr key={person.id}>
                <th scope="row">{person.name}
                  {person.capturedBuckets < report.coverage?.expectedBuckets && (
                    <small> · {person.capturedBuckets} buckets captured</small>
                  )}
                </th>
                <td>{formatParallelism(parallelism(person))}</td>
                <td>{formatMinutes(person.activeMinutes)}</td>
                <td>{formatMinutes(person.multipleSessionMinutes)}</td>
                <td>{formatMinutes(person.sessionMinutes)}</td>
                <td>{formatMinutes(person.sessionMinutesByRole.agent)}</td>
                <td>{formatMinutes(person.sessionMinutesByRole.subagent)}</td>
                <td>{formatMinutes(person.sessionMinutesByRole.unclassified)}</td>
                <td>{person.prompts}</td>
                {rank === "soloAgentMinutes" && (
                  <>
                    <td>{person.soloAgentMinutes === undefined ? "Unavailable" : formatMinutes(person.soloAgentMinutes)}</td>
                    <td>{person.peakSessions ?? "Unavailable"}</td>
                  </>
                )}
                {tokenRank && <td>{formatObservedTokens(tokenSnapshot?.people[person.id])}</td>}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

export default function DailyHistory({ tokens = false }) {
  const [rank, setRank] = useState("sessionMinutes");
  const [date, setDate] = useState(() => new URLSearchParams(window.location.search).get("date") ?? "");
  const [archive, setArchive] = useState(null);
  const [status, setStatus] = useState("loading");

  useEffect(() => {
    const controller = new AbortController();
    setStatus("loading");
    const query = date ? `?${new URLSearchParams({ date })}` : "";
    fetch(`/api/daily-reports${query}`, { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) {
          const { error } = await response.json();
          if (!controller.signal.aborted) setStatus(error === "daily_reports_disabled" ? "disabled" :
            error === "daily_report_not_found" ? "missing" : "unavailable");
          return;
        }
        const data = await response.json();
        if (!controller.signal.aborted) {
          setArchive(data);
          setStatus("ready");
        }
      }).catch(() => {
        if (!controller.signal.aborted) setStatus("unavailable");
      });
    return () => controller.abort();
  }, [date]);

  const report = status === "ready" ? archive.report : null;
  const latest = archive?.dates[0];
  function selectDate(nextDate) {
    const url = new URL(window.location.href);
    url.searchParams.set("date", nextDate);
    window.history.replaceState(null, "", url);
    setDate(nextDate);
  }

  return (
    <section className="daily-history" aria-labelledby="daily-history-title">
      <header>
        <h2 id="daily-history-title">Daily history</h2>
        {archive?.dates.length > 0 && (
          <label>
            Date (UTC)
            <select value={date || latest} onChange={(event) => selectDate(event.target.value)}>
              {archive.dates.map((day) => <option key={day}>{day}</option>)}
            </select>
          </label>
        )}
      </header>
      {status === "loading" && <p role="status">Loading daily history…</p>}
      {status === "disabled" && <p>Daily history is disabled on this instance.</p>}
      {status === "missing" && <p>No report was recorded for this date. <button type="button" onClick={() => {
        const url = new URL(window.location.href);
        url.searchParams.delete("date");
        window.history.replaceState(null, "", url);
        setDate("");
      }}>View latest</button></p>}
      {status === "unavailable" && <p role="alert">Daily history is unavailable.</p>}
      {status === "ready" && !report && <p>No completed days have been recorded yet.</p>}
      {report && (
        <>
          {report.date === latest && <p role="status">Latest report · {report.date} UTC</p>}
          {report.coverage?.evidence === "production_timeline_mirror" && (
            <p className="daily-history-note">
              Production timeline · {report.people.some(person => person.capturedBuckets === undefined)
                ? "Legacy snapshot · Per-person coverage unknown"
                : `Minimum coverage per person ${report.coverage.capturedBuckets} of ${report.coverage.expectedBuckets} buckets`}
              {report.coverage.capturedBuckets < report.coverage.expectedBuckets ? " · Partial day" : ""}
            </p>
          )}
          <p>
            {report.totals.activePeople} people with observed activity · {formatMinutes(report.totals.activeMinutes)} total active time · ≈{formatMinutes(report.totals.sessionMinutes)} total session time · {report.totals.prompts} prompts
          </p>
          {archive.previousTotals && (
            <p>Change from prior day · {formatChange(report.totals.activeMinutes - archive.previousTotals.activeMinutes)} active time · {formatChange(report.totals.sessionMinutes - archive.previousTotals.sessionMinutes)} session time</p>
          )}
          <HistoryTable report={report} rank={rank} setRank={setRank} tokens={tokens} />
        </>
      )}
    </section>
  );
}
