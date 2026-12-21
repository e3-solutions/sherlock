import { dueReportDate } from "./daily-reports.js";
import { compareSoloAgentDay } from "../shared/single-agent-window.js";

const EXPECTED_BUCKETS = 144;

export async function getDailyDigest(archive, { now = Date.now(), date = dueReportDate(now) } = {}) {
  const due = dueReportDate(now);
  if (!date || !due || date > due) return { status: "day_not_closed", date };
  const report = await archive.read(date);
  if (!report || report.date !== date ||
      report.coverage?.expectedBuckets !== EXPECTED_BUCKETS ||
      report.coverage.capturedBuckets !== EXPECTED_BUCKETS ||
      (report.coverage.evidence === "production_timeline_mirror" &&
        report.people.some(person => person.capturedBuckets !== EXPECTED_BUCKETS)) ||
      !report.people.length ||
      report.people.some(({ soloAgentMinutes, peakSessions }) =>
        !Number.isSafeInteger(soloAgentMinutes) || !Number.isSafeInteger(peakSessions))) {
    return { status: "incomplete", date };
  }
  if (await archive.wasAlerted(date)) return { status: "already_sent", date };
  const ranking = report.people.toSorted(compareSoloAgentDay);
  return { status: "ready", date, ranking };
}

export async function claimDailyDigest(archive, options) {
  const digest = await getDailyDigest(archive, options);
  if (digest.status !== "ready") return digest;
  if (!await archive.claimAlert(digest.date)) return { status: "claimed", date: digest.date };
  // The prior sender may have acknowledged the report while we acquired the claim.
  if (await archive.wasAlerted(digest.date)) {
    await archive.releaseAlert(digest.date);
    return { status: "already_sent", date: digest.date };
  }
  return digest;
}
