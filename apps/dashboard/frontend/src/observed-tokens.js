import { dashboardApiPath } from "./dashboard-paths.js";
import { useEffect, useState } from "react";

const number = new Intl.NumberFormat();

export function formatObservedTokens(usage) {
  if (!usage) return "Unavailable";
  return `${number.format(usage.knownTokens)}${usage.partial ? " (partial)" : ""}`;
}

export function formatTokenWindow({ start, end }) {
  const format = (date) => new Date(date).toISOString().slice(0, 16).replace("T", " ");
  return `${format(start)} to ${format(end)} UTC`;
}

export function useObservedTokens(enabled, date = "") {
  const [result, setResult] = useState(null);
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    const query = date ? `?${new URLSearchParams({ date })}` : "";
    fetch(dashboardApiPath(`local-token-usage${query}`), { signal: controller.signal, cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) throw new Error("token_snapshot_unavailable");
        const snapshot = await response.json();
        if (!Number.isFinite(Date.parse(snapshot.start)) || !Number.isFinite(Date.parse(snapshot.end)) ||
            !snapshot.people || typeof snapshot.people !== "object") throw new Error("invalid_token_snapshot");
        if (!controller.signal.aborted) setResult({ date, snapshot });
      }).catch(() => {
        if (!controller.signal.aborted) setResult({ date, snapshot: null });
      });
    return () => controller.abort();
  }, [date, enabled]);
  if (!enabled) return null;
  return result?.date === date ? result : null;
}
