import { randomUUID } from "node:crypto";
import { link, mkdir, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { isSoloAgentBucket } from "../shared/single-agent-window.js";

const DAY_MS = 86_400_000;
const RECORD_DELAY_MS = 15 * 60_000;
const HISTORY_DAYS = 14;
const CACHE_MS = 5 * 60_000;
const BUCKET_MINUTES = 10;
const BUCKET_COUNT = DAY_MS / (BUCKET_MINUTES * 60_000);

export function isReportDate(date) {
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const time = Date.parse(date);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === date;
}

export function dueReportDate(now = Date.now()) {
  const midnight = Math.floor(now / DAY_MS) * DAY_MS;
  return now - midnight >= RECORD_DELAY_MS
    ? new Date(midnight - DAY_MS).toISOString().slice(0, 10)
    : null;
}

export function priorReportDate(date) {
  return new Date(Date.parse(date) - DAY_MS).toISOString().slice(0, 10);
}

export function makeDailyReport(date, timeline, recordedAt = new Date()) {
  if (!isReportDate(date) || Date.parse(timeline.start) !== Date.parse(date) ||
      timeline.people.some(({ buckets }) => buckets.length !== BUCKET_COUNT)) {
    throw new Error("daily_report_window_mismatch");
  }
  const people = timeline.people.map(({ id, name, buckets, automatedRuns }) => {
    let activeMinutes = 0;
    let multipleSessionMinutes = 0;
    let prompts = 0;
    let soloAgentMinutes = 0;
    let peakSessions = 0;
    const sessionMinutesByRole = { agent: 0, subagent: 0, unclassified: 0 };
    let index = 0;
    for (const [agent, subagent, unclassified, promptCount] of buckets) {
      const sessions = agent + subagent + unclassified;
      if (isSoloAgentBucket({ agent, activity: sessions, automatedRuns: automatedRuns?.[index] })) {
        soloAgentMinutes += BUCKET_MINUTES;
      }
      index += 1;
      peakSessions = Math.max(peakSessions, sessions);
      if (sessions > 0) activeMinutes += BUCKET_MINUTES;
      if (sessions > 1) multipleSessionMinutes += BUCKET_MINUTES;
      sessionMinutesByRole.agent += agent * BUCKET_MINUTES;
      sessionMinutesByRole.subagent += subagent * BUCKET_MINUTES;
      sessionMinutesByRole.unclassified += unclassified * BUCKET_MINUTES;
      prompts += promptCount;
    }
    return { id, name, activeMinutes, multipleSessionMinutes, soloAgentMinutes, peakSessions, prompts, sessionMinutesByRole,
      sessionMinutes: Object.values(sessionMinutesByRole).reduce((sum, minutes) => sum + minutes, 0) };
  }).sort((a, b) => b.sessionMinutes - a.sessionMinutes || b.activeMinutes - a.activeMinutes);
  return {
    date,
    recordedAt: recordedAt.toISOString(),
    timeZone: "UTC",
    bucketMinutes: BUCKET_MINUTES,
    coverage: { expectedBuckets: BUCKET_COUNT, capturedBuckets: BUCKET_COUNT, ...timeline.coverage },
    people,
    totals: people.reduce((totals, person) => ({
      activePeople: totals.activePeople + Number(person.activeMinutes > 0),
      activeMinutes: totals.activeMinutes + person.activeMinutes,
      sessionMinutes: totals.sessionMinutes + person.sessionMinutes,
      prompts: totals.prompts + person.prompts,
    }), { activePeople: 0, activeMinutes: 0, sessionMinutes: 0, prompts: 0 }),
  };
}

export function createDailyReportArchive(directory, workspaceId) {
  const root = path.resolve(directory, workspaceId);
  const reportPath = (date) => path.join(root, `${date}.json`);
  return {
    async dates() {
      const entries = await readdir(root).catch((error) => {
        if (error.code === "ENOENT") return [];
        throw error;
      });
      return entries.filter((name) => name.endsWith(".json"))
        .map((name) => name.slice(0, -5)).filter(isReportDate).sort().reverse();
    },
    async read(date) {
      if (!isReportDate(date)) return null;
      try {
        return JSON.parse(await readFile(reportPath(date), "utf8"));
      } catch (error) {
        if (error.code === "ENOENT") return null;
        throw error;
      }
    },
    async save(report, { replace = false } = {}) {
      if (!isReportDate(report.date)) throw new Error("daily_report_invalid_date");
      await mkdir(root, { recursive: true, mode: 0o700 });
      const temporary = path.join(root, `.${randomUUID()}.tmp`);
      try {
        await writeFile(temporary, JSON.stringify(report) + "\n", { mode: 0o600, flag: "wx" });
        // Readers only see a complete file, including during mirror updates.
        if (replace) await rename(temporary, reportPath(report.date));
        else await link(temporary, reportPath(report.date));
        return true;
      } catch (error) {
        if (error.code === "EEXIST") return false;
        throw error;
      } finally {
        await unlink(temporary).catch((error) => {
          if (error.code !== "ENOENT") throw error;
        });
      }
    },
    async wasAlerted(date) {
      if (!isReportDate(date)) throw new Error("daily_report_invalid_date");
      try {
        await readFile(path.join(root, `.${date}.slack-sent`));
        return true;
      } catch (error) {
        if (error.code === "ENOENT") return false;
        throw error;
      }
    },
    async markAlerted(date) {
      if (!isReportDate(date)) throw new Error("daily_report_invalid_date");
      // A confirmed delivery belongs to the claim, even if the report changed.
      try {
        await rename(path.join(root, `.${date}.slack-claim`), path.join(root, `.${date}.slack-sent`));
      } catch (error) {
        if (error.code !== "ENOENT" || !await this.wasAlerted(date)) throw error;
      }
    },
    async claimAlert(date) {
      if (!isReportDate(date)) throw new Error("daily_report_invalid_date");
      try {
        await writeFile(path.join(root, `.${date}.slack-claim`), "", { mode: 0o600, flag: "wx" });
        return true;
      } catch (error) {
        if (error.code === "EEXIST") return false;
        throw error;
      }
    },
    async releaseAlert(date) {
      if (!isReportDate(date)) throw new Error("daily_report_invalid_date");
      await unlink(path.join(root, `.${date}.slack-claim`)).catch((error) => {
        if (error.code !== "ENOENT") throw error;
      });
    },
    async readMirrorSnapshot() {
      try {
        return JSON.parse(await readFile(path.join(root, ".mirror-snapshot"), "utf8"));
      } catch (error) {
        if (error.code === "ENOENT") return null;
        throw error;
      }
    },
    async saveMirrorSnapshot(snapshot) {
      await mkdir(root, { recursive: true, mode: 0o700 });
      const temporary = path.join(root, `.${randomUUID()}.tmp`);
      try {
        await writeFile(temporary, JSON.stringify(snapshot) + "\n", { mode: 0o600, flag: "wx" });
        await rename(temporary, path.join(root, ".mirror-snapshot"));
      } finally {
        await unlink(temporary).catch((error) => {
          if (error.code !== "ENOENT") throw error;
        });
      }
    },
  };
}

// The canonical database is the durable store. Keep at most one history read
// in flight per instance so date changes cannot consume both shared clients.
export function createCanonicalHistory(source, clock = Date.now) {
  const cache = new Map();
  const controller = new AbortController();
  let pending;
  function dates() {
    const now = clock();
    const last = Math.floor((now - RECORD_DELAY_MS) / DAY_MS) * DAY_MS - DAY_MS;
    return Array.from({ length: HISTORY_DAYS }, (_, i) =>
      new Date(last - i * DAY_MS).toISOString().slice(0, 10));
  }
  async function read(date) {
    const available = dates();
    if (!available.includes(date)) return null;
    for (const [day, entry] of cache) {
      if (entry.expires <= clock() || !available.includes(day)) cache.delete(day);
    }
    if (cache.has(date)) return cache.get(date).report;
    if (pending) {
      if (pending.date === date) return pending.promise;
      // Serialize different dates while sharing identical requests.
      await pending.promise.catch(() => {});
      return read(date);
    }
    controller.signal.throwIfAborted();
    const now = new Date(Date.parse(date) + DAY_MS);
    const promise = source.fetchDay({ now, signal: controller.signal }).then((timeline) => {
      const report = makeDailyReport(date, timeline, new Date(clock()));
      cache.set(date, { report, expires: clock() + CACHE_MS });
      return report;
    }).finally(() => { pending = undefined; });
    pending = { date, promise };
    return promise;
  }
  return { dates, read, close: () => controller.abort() };
}
