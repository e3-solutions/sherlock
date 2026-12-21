import { expect, it } from "vitest";
import { buildMirroredDays, compactTimeline, updateMirror } from "./daily-mirror.js";

function snapshot(start, agentCount) {
  return compactTimeline({
    start,
    read: new Date(Date.parse(start) + 86_400_000 + 90_000).toISOString(),
    snapshot: "excludes-token",
    people: [{
      id: "synthetic", name: "Demo", overview: "excluded",
      buckets: Array.from({ length: 144 }, () => [agentCount, 0, 0, 0]),
    }],
  });
}

it("labels both partial calendar days when only one production snapshot is available", () => {
  const sample = snapshot("2026-12-18T10:30:00Z", 1);
  const days = buildMirroredDays(null, sample);
  expect(days.map(({ date, coverage }) => [date, coverage.capturedBuckets])).toEqual([
    ["2026-12-18", 81], ["2026-12-19", 63],
  ]);
  expect(sample).not.toHaveProperty("snapshot");
  expect(sample.people[0]).not.toHaveProperty("overview");
});

it("joins overlapping reads at midnight without counting shared buckets twice", () => {
  const previous = snapshot("2026-12-18T23:40:00Z", 1);
  const current = snapshot("2026-12-19T00:40:00Z", 2);
  const [complete, today] = buildMirroredDays(previous, current);
  expect(complete.coverage.capturedBuckets).toBe(144);
  expect(complete.totals.activeMinutes).toBe(1440);
  expect(complete.totals.sessionMinutes).toBe(2840);
  expect(today.coverage.capturedBuckets).toBe(4);
  expect(today.totals.sessionMinutes).toBe(80);
});

it("uses the latest roster and does not credit missing buckets to a new person", () => {
  const previous = snapshot("2026-12-18T23:40:00Z", 1);
  const current = snapshot("2026-12-19T00:40:00Z", 1);
  current.people[0].id = "new";
  const [report] = buildMirroredDays(previous, current);
  expect(report.people.map(person => person.id)).toEqual(["new"]);
  expect(report.people[0].capturedBuckets).toBe(140);
  expect(report.coverage.capturedBuckets).toBe(140);
});

it("keeps the rolled-off prefix and reconciles late evidence on every overlapping read", async () => {
  const reports = new Map();
  let last;
  const archive = {
    read: async date => reports.get(date),
    save: async day => reports.set(day.date, day),
    readMirrorSnapshot: async () => last,
    saveMirrorSnapshot: async value => { last = JSON.parse(JSON.stringify(value)); },
  };
  await updateMirror(archive, snapshot("2026-12-19T00:00:00Z", 1));
  await updateMirror(archive, snapshot("2026-12-19T01:00:00Z", 2));
  await updateMirror(archive, snapshot("2026-12-19T02:00:00Z", 3));
  const day = reports.get("2026-12-19");
  expect(day.coverage.capturedBuckets).toBe(144);
  expect(day.totals.sessionMinutes).toBe(60 + 120 + 1320 * 3);
  await updateMirror(archive, snapshot("2026-12-21T02:00:00Z", 0));
  expect(reports.get("2026-12-21").coverage.capturedBuckets).toBe(132);
});
