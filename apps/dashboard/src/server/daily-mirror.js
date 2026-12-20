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
  const people = value.people.map(({ id, name, buckets, automatedRuns }) => {
    if (typeof id !== "string" || typeof name !== "string" || !Array.isArray(buckets) ||
        buckets.length !== BUCKET_COUNT || !buckets.every(validBucket) ||
        (automatedRuns && (!Array.isArray(automatedRuns) || automatedRuns.length !== BUCKET_COUNT ||
          !automatedRuns.every((count) => Number.isSafeInteger(count) && count >= 0)))) {
      throw new Error("invalid_mirror_person");
    }
    return { id, name, buckets, ...(automatedRuns ? { automatedRuns } : {}) };
  });
  return { start, read, people };
}

export function buildMirroredDays(previous, current) {
  const dates = [...new Set([utcDate(current.start), utcDate(current.start + DAY_MS - 1)])];
  return dates.map((date) => {
    const start = Date.parse(date);
    const covered = new Set();
    const people = new Map();
    for (const sample of [previous, current]) {
      if (!sample) continue;
      const left = Math.max(start, sample.start);
      const right = Math.min(start + DAY_MS, sample.start + DAY_MS);
      if (left >= right) continue;
      for (let timestamp = left; timestamp < right; timestamp += BUCKET_MS) covered.add(timestamp);
      for (const { id, name, buckets, automatedRuns } of sample.people) {
        if (!people.has(id)) {
          people.set(id, {
            id, name, buckets: Array.from({ length: BUCKET_COUNT }, () => [0, 0, 0, 0]),
            automatedRuns: Array(BUCKET_COUNT).fill(0),
          });
        }
        const person = people.get(id);
        person.name = name;
        for (let timestamp = left; timestamp < right; timestamp += BUCKET_MS) {
          person.buckets[(timestamp - start) / BUCKET_MS] = buckets[(timestamp - sample.start) / BUCKET_MS];
          person.automatedRuns[(timestamp - start) / BUCKET_MS] = automatedRuns?.[(timestamp - sample.start) / BUCKET_MS] ?? 0;
        }
      }
    }
    return makeDailyReport(date, {
      start: new Date(start).toISOString(),
      people: [...people.values()],
      coverage: {
        evidence: "production_timeline_mirror",
        capturedBuckets: covered.size,
        expectedBuckets: BUCKET_COUNT,
        through: new Date(Math.min(start + DAY_MS, current.start + DAY_MS)).toISOString(),
      },
    });
  });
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
    const previous = await archive.readMirrorSnapshot();
    if (previous && current.read <= previous.read) return;
    for (const report of buildMirroredDays(previous, current)) {
      const saved = await archive.read(report.date);
      const oldBuckets = saved?.coverage.capturedBuckets ?? 0;
      const newBuckets = report.coverage.capturedBuckets;
      if (newBuckets > oldBuckets || (newBuckets === oldBuckets && newBuckets < BUCKET_COUNT)) {
        await archive.save(report, { replace: true });
      }
    }
    await archive.saveMirrorSnapshot(current);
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
