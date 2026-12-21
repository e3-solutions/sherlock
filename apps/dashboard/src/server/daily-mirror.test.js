import { expect, it } from "vitest";
import { buildMirroredDays, compactTimeline } from "./daily-mirror.js";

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
