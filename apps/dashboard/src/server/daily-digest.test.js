import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createDailyReportArchive } from "./daily-reports.js";
import { claimDailyDigest, getDailyDigest } from "./daily-digest.js";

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

it("allows one sender and holds the claim across ambiguous delivery", async () => {
  await archive.save(report());
  const results = await Promise.all([claimDailyDigest(archive, { now }), claimDailyDigest(archive, { now })]);
  expect(results.map(result => result.status).sort()).toEqual(["claimed", "ready"]);
  expect(results.find(result => result.status === "ready").ranking.map(person => person.name))
    .toEqual(["Solo", "Parallel", "Idle <&>"]);
  expect(await claimDailyDigest(archive, { now })).toMatchObject({ status: "claimed" });
  await archive.releaseAlert(date);
  expect(await claimDailyDigest(archive, { now })).toMatchObject({ status: "ready" });
  await archive.markAlerted(date);
  await archive.releaseAlert(date);
  expect(await claimDailyDigest(archive, { now })).toMatchObject({ status: "already_sent" });
});

it("rejects mirror totals without verified full coverage for everyone", async () => {
  const day = report();
  day.coverage.evidence = "production_timeline_mirror";
  await archive.save(day);
  expect(await claimDailyDigest(archive, { now })).toMatchObject({ status: "incomplete" });
  day.people.forEach(person => { person.capturedBuckets = 144; });
  day.people[0].capturedBuckets = 143;
  await archive.save(day, { replace: true });
  expect(await claimDailyDigest(archive, { now })).toMatchObject({ status: "incomplete" });
});
