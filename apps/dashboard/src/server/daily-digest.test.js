import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDailyReportArchive } from "./daily-reports.js";
import { createDailySlackAlert, deliverDailyDigest, getDailyDigest } from "./daily-digest.js";

const date = "2026-12-18";
const now = Date.parse("2026-12-19T00:15:00Z");
let directory;
let archive;

beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "bonaparte-digest-"));
  archive = createDailyReportArchive(directory, "test");
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

function report(capturedBuckets = 144) {
  return {
    date, coverage: { capturedBuckets, expectedBuckets: 144 },
    people: [
      { name: "Parallel", soloAgentMinutes: 0, activeMinutes: 30, sessionMinutes: 120, peakSessions: 4 },
      { name: "Solo", soloAgentMinutes: 30, activeMinutes: 30, sessionMinutes: 30, peakSessions: 1 },
      { name: "Idle <&>", soloAgentMinutes: 0, activeMinutes: 0, sessionMinutes: 0, peakSessions: 0 },
    ],
  };
}

it("skips an unclosed day and a completed date with incomplete coverage", async () => {
  await archive.save(report(143));
  await expect(getDailyDigest(archive, { date, now: now - 1 })).resolves.toMatchObject({ status: "day_not_closed" });
  await expect(getDailyDigest(archive, { date, now })).resolves.toMatchObject({ status: "incomplete" });
});

it("posts a ranked, dated roster and mention only once across concurrent deliveries", async () => {
  await archive.save(report());
  const send = vi.fn().mockResolvedValue({ ok: true });
  const alert = createDailySlackAlert("https://hooks.slack.com/services/test-only", "U123", send);
  const args = { archive, alert, signal: new AbortController().signal, date, now };
  const results = await Promise.all([deliverDailyDigest(args), deliverDailyDigest(args)]);
  expect(results).toContain("sent");
  expect(send).toHaveBeenCalledTimes(1);
  const { text } = JSON.parse(send.mock.calls[0][1].body);
  expect(text).toContain("<@U123> *Bonaparte daily ranking · 2026-12-18 (UTC)*");
  expect(text).toContain("1. Solo · 30m solo");
  expect(text).toContain("2. Parallel · 0m solo");
  expect(text).toContain("3. Idle &lt;&amp;&gt; · 0m solo");
  await expect(deliverDailyDigest(args)).resolves.toBe("already_sent");
});

it("opens a retry after a definite rejection and holds an uncertain send claim", async () => {
  await archive.save(report());
  const alert = vi.fn().mockResolvedValueOnce(false).mockRejectedValueOnce(new Error("uncertain"));
  const args = { archive, alert, signal: new AbortController().signal, date, now };
  await expect(deliverDailyDigest(args)).resolves.toBe("rejected");
  await expect(deliverDailyDigest(args)).rejects.toThrow("uncertain");
  await expect(deliverDailyDigest(args)).resolves.toBe("claimed");
  expect(alert).toHaveBeenCalledTimes(2);
});
