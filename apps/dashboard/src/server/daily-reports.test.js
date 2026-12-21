import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import {
  createCanonicalHistory, createDailyReportArchive, dueReportDate, isReportDate, makeDailyReport,
} from "./daily-reports.js";

const date = "2026-12-18";

function fixture() {
  const buckets = Array.from({ length: 144 }, () => [0, 0, 0, 0]);
  buckets[0] = [1, 2, 0, 1];
  buckets[143] = [0, 0, 1, 2];
  return { start: `${date}T00:00:00Z`, snapshot: "discarded", people: [{ id: "a", name: "Demo", buckets }] };
}

it("waits for the UTC calendar day to finish and settle", () => {
  expect(dueReportDate(Date.parse("2026-12-19T00:14:59Z"))).toBeNull();
  expect(dueReportDate(Date.parse("2026-12-19T00:15:00Z"))).toBe(date);
  expect(isReportDate("2026-02-29")).toBe(false);
  expect(isReportDate("../2026-12-18")).toBe(false);
});

it("integrates parallel session time and stores only daily aggregates", () => {
  const report = makeDailyReport(date, fixture());
  expect(report.people).toEqual([{
    id: "a", name: "Demo", activeMinutes: 20, multipleSessionMinutes: 10, sessionMinutes: 40,
    soloAgentMinutes: 0, peakSessions: 3,
    sessionMinutesByRole: { agent: 10, subagent: 20, unclassified: 10 }, prompts: 3,
  }]);
  expect(report.totals).toEqual({ activePeople: 1, activeMinutes: 20, sessionMinutes: 40, prompts: 3 });
  expect(report).not.toHaveProperty("snapshot");
  expect(() => makeDailyReport("2026-12-17", fixture())).toThrow("daily_report_window_mismatch");
});

it("publishes one complete report per date and isolates workspaces", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "bonaparte-daily-"));
  try {
    const a = createDailyReportArchive(directory, "workspace-a");
    const b = createDailyReportArchive(directory, "workspace-b");
    const report = makeDailyReport(date, fixture());
    expect(await a.dates()).toEqual([]);
    expect((await Promise.all([a.save(report), a.save(report)])).sort()).toEqual([false, true]);
    expect(await a.dates()).toEqual([date]);
    expect(await a.read(date)).toEqual(report);
    expect(await b.read(date)).toBeNull();
    expect(await a.wasAlerted(date)).toBe(false);
    await expect(a.markAlerted(date)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await a.claimAlert(date)).toBe(true);
    await a.markAlerted(date);
    await a.markAlerted(date);
    expect(await a.wasAlerted(date)).toBe(true);
    expect(await a.dates()).toEqual([date]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it("bounds canonical history, coalesces reads and refreshes corrections", async () => {
  let now = Date.parse("2026-12-19T00:14:00Z");
  let reads = 0;
  const history = createCanonicalHistory({
    async fetchDay({ now: end }) {
      expect(end.toISOString()).toBe("2026-12-19T00:00:00.000Z");
      reads++;
      const data = fixture();
      data.people[0].buckets[0][0] = reads;
      return data;
    },
  }, () => now);
  expect(history.dates()[0]).toBe("2026-12-17");
  now += 60_000;
  expect(history.dates()).toHaveLength(14);
  expect(history.dates()[0]).toBe(date);
  expect(await history.read("2026-11-01")).toBeNull();
  const first = history.read(date);
  const second = history.read(date);
  expect(await first).toEqual(await second);
  expect((await history.read(date)).totals.sessionMinutes).toBe(40);
  expect(reads).toBe(1);
  now += 300_000;
  expect((await history.read(date)).totals.sessionMinutes).toBe(50);
});
