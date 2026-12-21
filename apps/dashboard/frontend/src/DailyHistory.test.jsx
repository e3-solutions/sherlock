import { fireEvent, render, screen, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import DailyHistory from "./DailyHistory.jsx";

it("explains the difference between occupied minutes and session-minutes", async () => {
  const date = "2026-12-19";
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({
      dates: [date],
      report: { date, totals: { activePeople: 0, activeMinutes: 0, sessionMinutes: 0, prompts: 0 }, people: [] },
    }),
  }));
  try {
    render(<DailyHistory />);
    const active = await screen.findByRole("button", { name: "Observed active time" });
    const multiple = screen.getByRole("button", { name: "Multi-session time" });
    const session = screen.getByRole("button", { name: "Estimated session time" });
    expect(screen.getByText("Subset of active time")).toBeVisible();

    fireEvent.mouseEnter(multiple);
    expect(screen.getByText(/Those minutes are already included in observed active time/, {
      selector: "#daily-column-help p",
    })).toBeVisible();

    fireEvent.focus(active);
    expect(screen.getByText(/at least one observed session/, { selector: "#daily-column-help p" })).toBeVisible();

    fireEvent.click(session);
    expect(screen.getByText(/Three sessions in one bucket contribute 30 session-minutes/, {
      selector: "#daily-column-help p",
    })).toBeVisible();
    expect(session).toHaveAccessibleDescription(/per observed session/);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("ranks a daily report by observed tokens and keeps missing counts visible", async () => {
  const date = "2026-12-19";
  const person = (id, name, sessionMinutes) => ({
    id, name, sessionMinutes, activeMinutes: 20, multipleSessionMinutes: 0, prompts: 0,
    sessionMinutesByRole: { agent: sessionMinutes, subagent: 0, unclassified: 0 },
  });
  const report = {
    date,
    totals: { activePeople: 2, activeMinutes: 40, sessionMinutes: 60, prompts: 0 },
    people: [person("first", "First", 40), person("second", "Second", 20)],
  };
  vi.stubGlobal("fetch", vi.fn(async (url) => ({
    ok: true,
    json: async () => url.startsWith("/api/local-token-usage") ? {
      start: `${date}T00:00:00Z`,
      end: `${date}T10:30:00Z`,
      people: { second: { knownTokens: 1200, partial: true } },
    } : { dates: [date], report },
  })));
  try {
    render(<DailyHistory tokens />);
    const rank = await screen.findByLabelText("Rank by");
    fireEvent.change(rank, { target: { value: "observedTokens" } });
    expect(await screen.findByText("1,200 (partial)")).toBeVisible();
    const rows = within(screen.getByRole("table")).getAllByRole("row");
    expect(rows[1]).toHaveTextContent("Second");
    expect(rows[2]).toHaveTextContent("Unavailable");
  } finally {
    vi.unstubAllGlobals();
  }
});

it("preserves ranking across dates and hides unavailable token sorting", async () => {
  const dates = ["2026-12-19", "2026-12-18"];
  vi.stubGlobal("fetch", vi.fn(async url => ({
    ok: true,
    json: async () => ({
      dates,
      report: {
        date: new URL(url, window.location.href).searchParams.get("date") || dates[0],
        totals: { activePeople: 0, activeMinutes: 0, sessionMinutes: 0, prompts: 0 },
        people: [],
      },
    }),
  })));
  try {
    render(<DailyHistory />);
    fireEvent.change(await screen.findByLabelText("Rank by"), { target: { value: "prompts" } });
    fireEvent.change(screen.getByLabelText("Date (UTC)"), { target: { value: dates[1] } });
    await screen.findByText("Activity by person for 2026-12-18 UTC");
    expect(screen.getByLabelText("Rank by")).toHaveValue("prompts");
    expect(screen.queryByText("Observed tokens")).toBeNull();
  } finally {
    window.history.replaceState(null, "", "/");
    vi.unstubAllGlobals();
  }
});

it("ranks by average sessions per active bucket without another fetch", async () => {
  const date = "2026-12-19";
  const people = [["Idle", 0, 0], ["Long", 60, 120], ["Short", 10, 30]].map(
    ([name, activeMinutes, sessionMinutes]) => ({
      id: name, name, activeMinutes, sessionMinutes, multipleSessionMinutes: activeMinutes, prompts: 0,
      sessionMinutesByRole: { agent: sessionMinutes, subagent: 0, unclassified: 0 },
    }),
  );
  const report = { date, people, totals: { activePeople: 2, activeMinutes: 70, sessionMinutes: 150, prompts: 0 } };
  const fetchReport = vi.fn(async () => ({ ok: true, json: async () => ({ dates: [date], report }) }));
  vi.stubGlobal("fetch", fetchReport);
  try {
    render(<DailyHistory />);
    const rank = await screen.findByLabelText("Rank by");
    const calls = fetchReport.mock.calls.length;
    fireEvent.change(rank, { target: { value: "parallelism" } });
    expect(screen.getAllByRole("rowheader").map(cell => cell.textContent)).toEqual(["Short", "Long", "Idle"]);
    expect(screen.getByRole("cell", { name: "3.0×" })).toBeVisible();
    expect(screen.getByRole("cell", { name: "No activity" })).toBeVisible();
    expect(fetchReport).toHaveBeenCalledTimes(calls);
  } finally {
    vi.unstubAllGlobals();
  }
});
