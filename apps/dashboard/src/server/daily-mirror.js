import { makeDailyReport } from "./daily-reports.js";

const BUCKET_MS = 600_000;
const BUCKET_COUNT = 144;
const DAY_MS = BUCKET_MS * BUCKET_COUNT;
const MIRROR_INTERVAL_MS = 60 * 60_000;
const TIMELINE_URL = "https://bonaparte.e3g.ai/api/flame";

const utcDate = (time) => new Date(time).toISOString().slice(0, 10);
const validBucket = (bucket) => Array.isArray(bucket) && bucket.length === 4 &&
  bucket.every((count) => Number.isSafeInteger(count) && count >= 0);

export function compactTimeline(value) {
  const start = Date.parse(value?.start);
  const read = Date.parse(value?.read);
  if (!Number.isSafeInteger(start) || start % BUCKET_MS !== 0 || !Number.isSafeInteger(read) ||
      read < start + DAY_MS || !Array.isArray(value.people) || value.people.length > 1000) {
    throw new Error("invalid_mirror_timeline");
  }
  const ids = new Set();
  const people = value.people.map(({ id, name, buckets, automatedRuns }) => {
    if (typeof id !== "string" || !id || ids.has(id) || typeof name !== "string" || !Array.isArray(buckets) ||
        buckets.length !== BUCKET_COUNT || !buckets.every(validBucket) ||
        (automatedRuns && (!Array.isArray(automatedRuns) || automatedRuns.length !== BUCKET_COUNT ||
          !automatedRuns.every((count) => Number.isSafeInteger(count) && count >= 0)))) {
      throw new Error("invalid_mirror_person");
    }
    ids.add(id);
    return { id, name, buckets, ...(automatedRuns ? { automatedRuns } : {}) };
  });
  return { start, read, people };
}

// Retain the prefix that rolled out of the latest snapshot. Missing samples
// stay null until report rendering, so a missing bucket is distinct from zero.
function mergeDays(previous, current) {
  const dates = new Set([utcDate(current.start), utcDate(current.start + DAY_MS - 1)]);
  return [...dates].map((date) => {
    const start = Date.parse(date);
    const priorDay = previous?.days?.find(day => day.start === start);
    const prior = previous?.days ? priorDay : previous;
    const priorPeople = new Map(prior?.people.map(person => [person.id, person]));
    const people = current.people.map(({ id, name, buckets, automatedRuns }) => {
      const older = priorPeople.get(id);
      const counts = Array(BUCKET_COUNT).fill(null);
      const runs = Array(BUCKET_COUNT).fill(0);
      for (let index = 0; index < BUCKET_COUNT; index++) {
        const time = start + index * BUCKET_MS;
        const offset = (time - current.start) / BUCKET_MS;
        if (offset >= 0 && offset < BUCKET_COUNT) {
          counts[index] = buckets[offset];
          runs[index] = automatedRuns?.[offset] ?? 0;
        } else if (older) {
          const oldIndex = (time - prior.start) / BUCKET_MS;
          counts[index] = older.buckets[oldIndex] ?? null;
          runs[index] = older.automatedRuns?.[oldIndex] ?? 0;
        }
      }
      return { id, name, buckets: counts, automatedRuns: runs };
    });
    return { start, people };
  });
}

function summarizeDay(day) {
  const counts = new Map(day.people.map(person => [
    person.id, person.buckets.filter(Boolean).length,
  ]));
  const report = makeDailyReport(utcDate(day.start), {
    start: new Date(day.start).toISOString(),
    people: day.people.map(person => ({
      ...person, buckets: person.buckets.map(bucket => bucket ?? [0, 0, 0, 0]),
    })),
    coverage: {
      evidence: "production_timeline_mirror",
      capturedBuckets: counts.size ? Math.min(...counts.values()) : 0,
      expectedBuckets: BUCKET_COUNT,
    },
  });
  for (const person of report.people) person.capturedBuckets = counts.get(person.id);
  return report;
}

export function buildMirroredDays(previous, current) {
  return mergeDays(previous, current).map(summarizeDay);
}

export async function updateMirror(archive, current) {
  const previous = await archive.readMirrorSnapshot();
  if (previous && current.read <= previous.read) return;
  const days = mergeDays(previous, current);
  for (const day of days) {
    const report = summarizeDay(day);
    const saved = await archive.read(report.date);
    // A legacy snapshot may lack the archived prefix after an upgrade.
    if (saved && !saved.people.some(person => person.capturedBuckets !== undefined) &&
        saved.coverage.capturedBuckets > report.coverage.capturedBuckets) continue;
    await archive.save(report, { replace: true });
  }
  await archive.saveMirrorSnapshot({ read: current.read, days });
}

export function startDailyMirror({ archive, log }) {
  const controller = new AbortController();
  let pending;
  async function sync() {
    const response = await fetch(TIMELINE_URL, {
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]),
      redirect: "error",
      headers: { Accept: "application/json", "Accept-Encoding": "gzip, br" },
    });
    if (!response.ok) throw new Error("mirror_timeline_unavailable");
    const current = compactTimeline(await response.json());
    await updateMirror(archive, current);
    log({ event: "daily_mirror_synced", through: new Date(current.start + DAY_MS).toISOString() });
  }
  function tick() {
    if (pending) return;
    pending = sync().catch(() => {
      if (!controller.signal.aborted) log({ event: "daily_mirror_failed" });
    }).finally(() => { pending = undefined; });
  }
  tick();
  const timer = setInterval(tick, MIRROR_INTERVAL_MS);
  timer.unref();
  return async () => {
    clearInterval(timer);
    controller.abort();
    await pending;
  };
}
