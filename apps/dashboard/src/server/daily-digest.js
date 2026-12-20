import { dueReportDate } from "./daily-reports.js";
import { compareSoloAgentDay } from "../shared/single-agent-window.js";

const DELIVERY_INTERVAL_MS = 5 * 60_000;
const EXPECTED_BUCKETS = 144;

export async function getDailyDigest(archive, { now = Date.now(), date = dueReportDate(now) } = {}) {
  const due = dueReportDate(now);
  if (!date || !due || date > due) return { status: "day_not_closed", date };
  const report = await archive.read(date);
  if (!report || report.date !== date ||
      report.coverage?.expectedBuckets !== EXPECTED_BUCKETS ||
      report.coverage.capturedBuckets !== EXPECTED_BUCKETS ||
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

function displayDuration(minutes) {
  const hours = Math.floor(minutes / 60);
  return hours ? `${hours}h ${minutes % 60}m` : `${minutes}m`;
}

function escapeSlackText(text) {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replace(/[\r\n]+/g, " ");
}

export function formatDailySlackDigest({ date, ranking }, mentionId) {
  if (!/^[UW][A-Z0-9]+$/.test(mentionId ?? "")) throw new Error("daily_report_invalid_slack_mention");
  return [
    `<@${mentionId}> *Bonaparte daily ranking · ${date} (UTC)*`,
    `Full 24-hour Bonaparte roster · ${ranking.length} people · Ranked by solo-agent time.`,
    ...ranking.map(({ name, soloAgentMinutes, activeMinutes, sessionMinutes, peakSessions }, index) =>
      `${index + 1}. ${escapeSlackText(name)} · ${displayDuration(soloAgentMinutes)} solo · ${displayDuration(activeMinutes)} active · ${displayDuration(sessionMinutes)} session time · peak ${peakSessions}`),
    "<https://bonaparte.e3g.ai/|Open Bonaparte>",
  ].join("\n");
}

export function createDailySlackAlert(webhook, mentionId, send = fetch) {
  const endpoint = new URL(webhook);
  if (endpoint.origin !== "https://hooks.slack.com" || !endpoint.pathname.startsWith("/services/") ||
      endpoint.username || endpoint.password) throw new Error("daily_report_invalid_slack_webhook");
  if (!/^[UW][A-Z0-9]+$/.test(mentionId ?? "")) throw new Error("daily_report_invalid_slack_mention");
  return async (digest, signal) => {
    const response = await send(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      body: JSON.stringify({ text: formatDailySlackDigest(digest, mentionId), unfurl_links: false }),
    });
    return response.ok;
  };
}

export async function deliverDailyDigest({ archive, alert, signal, date, now }) {
  if (signal.aborted) return "stopped";
  const digest = await claimDailyDigest(archive, { date, now });
  if (digest.status !== "ready") return digest.status;
  // Leave the claim in place if delivery is ambiguous so a retry cannot double-post.
  if (!await alert(digest, signal)) {
    await archive.releaseAlert(digest.date);
    return "rejected";
  }
  await archive.markAlerted(digest.date);
  await archive.releaseAlert(digest.date);
  return "sent";
}

export function startDailyDigestDelivery({ archive, alert, log }) {
  const controller = new AbortController();
  let pending;
  function tick() {
    if (pending) return;
    const date = dueReportDate();
    if (!date) return;
    pending = deliverDailyDigest({ archive, alert, signal: controller.signal, date })
      .then((status) => {
        if (status === "sent" || status === "rejected") log({ event: `daily_digest_${status}`, date });
      }).catch(() => {
        if (!controller.signal.aborted) log({ event: "daily_digest_delivery_uncertain", date });
      }).finally(() => { pending = undefined; });
  }
  tick();
  const timer = setInterval(tick, DELIVERY_INTERVAL_MS);
  timer.unref();
  return async () => {
    clearInterval(timer);
    controller.abort();
    await pending;
  };
}
