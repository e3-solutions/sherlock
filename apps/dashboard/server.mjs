import { createBonapartePortal } from "./src/server/bonaparte-portal.js";
import { createProviderUsageSource } from "./src/server/provider-usage-source.js";
import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  DirectFlameSource,
  FlameSourceError,
  validateDashboardEmailDomain,
} from "./src/server/flame-source.js";
import { createExcerptAuditStore, createExcerptAuditWriter } from "./src/server/mcp-excerpt-audit.js";
import { createPresenceSource } from "./src/server/mcp-presence.js";
import {
  IDENTITY_PASS_SECRET_MIN_LENGTH,
  createExcerptGuard,
} from "./src/server/mcp-excerpt-guard.js";
import { createMcpHttpRoute } from "./src/server/mcp-http.js";
import { createBonaparteMcpProtocol } from "./src/server/mcp-server.js";
import { createSherlockQuerySource } from "./src/server/mcp-query-source.js";
import { createSherlockSearchSource } from "./src/server/mcp-search-source.js";
import { createCachedMcpSource } from "./src/server/mcp-source.js";
import { authorizedFlameRepresentation, FlameDayCache } from "./src/server/flame-cache.js";
import {
  flameRepresentationHeaders,
  mimeTypeForPath,
  selectJsonRepresentation,
} from "./src/server/http-delivery.js";
import { FreshnessCache } from "./src/server/freshness-cache.js";
import { startDailyMirror } from "./src/server/daily-mirror.js";
import {
  createDailyReportArchive, createCanonicalHistory, isReportDate, priorReportDate,
} from "./src/server/daily-reports.js";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.join(ROOT, "dist");
const PORT = Number.parseInt(process.env.PORT ?? "8000", 10);
const workspaceId = process.env.SHERLOCK_WORKSPACE_ID ?? "";
const dashboardEmailDomain = process.env.SHERLOCK_DASHBOARD_EMAIL_DOMAIN ?? "";
const databaseUrl = process.env.SUPABASE_DB_URL ?? "";
// Local files must never be exposed by the hosted listener.
const localMirror = !process.env.K_SERVICE && process.env.SHERLOCK_DAILY_MIRROR === "bonaparte"
  && Boolean(process.env.SHERLOCK_DAILY_REPORT_DIR);
const localUsageFile = localMirror && process.env.SHERLOCK_LOCAL_USAGE_FILE;
const mcpToken = process.env.SHERLOCK_MCP_TOKEN ?? "";
const mcpIdentitySecret = (process.env.SHERLOCK_IDENTITY_PASS_SECRET ?? "").trim();
if (mcpIdentitySecret.length < IDENTITY_PASS_SECRET_MIN_LENGTH) {
  console.log(JSON.stringify({ event: "mcp_identity_pass_unconfigured", sharedExcerptBucket: true }));
}
const maxPeople = Number.parseInt(process.env.SHERLOCK_DASHBOARD_MAX_PEOPLE ?? "500", 10);
const projectionEnabled = process.env.SHERLOCK_FRAME_PROJECTION_ENABLED !== "false";
const validWorkspaceId =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
    .test(workspaceId);
const validMaxPeople = Number.isInteger(maxPeople) && maxPeople > 0 && maxPeople <= 1000;
let validDashboardEmailDomain = false;
try {
  validateDashboardEmailDomain(dashboardEmailDomain);
  validDashboardEmailDomain = true;
} catch {
  validDashboardEmailDomain = false;
}
const source = databaseUrl && validWorkspaceId && validMaxPeople && validDashboardEmailDomain
  ? new DirectFlameSource({
      databaseUrl,
      workspaceId,
      expectedEmailDomain: dashboardEmailDomain,
      maxPeople,
      projectionEnabled,
      timelineOverviews: process.env.SHERLOCK_TIMELINE_OVERVIEWS_ENABLED === "true",
    })
  : null;

let databaseVerified = false;
async function loadTimeline({ signal }) {
  if (!databaseVerified) {
    const readiness = await source.readiness({ signal });
    if (readiness.status !== "ok") throw new FlameSourceError(readiness.reason);
    databaseVerified = true;
  }
  return await source.fetchDay({ signal });
}

async function loadFreshness({ signal }) {
  if (!databaseVerified) {
    const readiness = await source.readiness({ signal });
    if (readiness.status !== "ok") throw new FlameSourceError(readiness.reason);
    databaseVerified = true;
  }
  return await source.fetchFreshness({ signal });
}

const cache = source
  ? new FlameDayCache({
      load: loadTimeline,
      log: (event) => console.log(JSON.stringify(event)),
    })
  : null;
const freshnessCache = source
  ? new FreshnessCache({
      load: loadFreshness,
      log: (event) => console.log(JSON.stringify(event)),
    })
  : null;
if (source) await source.reserveCapacity();
cache?.start();
freshnessCache?.start();
const mirrorArchive = localMirror
  ? createDailyReportArchive(process.env.SHERLOCK_DAILY_REPORT_DIR, "bonaparte-mirror")
  : null;
const dailyReports = mirrorArchive ?? (source && process.env.SHERLOCK_DAILY_HISTORY === "canonical"
  ? createCanonicalHistory(source)
  : null);
const stopDailyReports = mirrorArchive && startDailyMirror({
  archive: mirrorArchive,
  log: (event) => console.log(JSON.stringify(event)),
});
const providerUsageSource = source ? createProviderUsageSource(source) : null;
const searchSource = source ? createSherlockSearchSource(source) : null;
const presenceSource = source
  ? createPresenceSource(source, { resolvePerson: searchSource.resolvePerson })
  : null;
const mcpSource = source && cache ? createCachedMcpSource({
  cache,
  source,
  querySource: createSherlockQuerySource(source),
  providerUsageSource,
  searchSource,
}) : null;
const excerptAuditStore = mcpSource ? createExcerptAuditStore(source) : null;
const excerptAuditWriter = excerptAuditStore
  ? createExcerptAuditWriter({ store: excerptAuditStore })
  : null;
const mcpProtocol = mcpSource
  ? createBonaparteMcpProtocol(mcpSource, {
      guard: createExcerptGuard({ audit: excerptAuditWriter }),
      auditStore: excerptAuditStore,
      presenceSource,
      log: (event) => console.log(JSON.stringify(event)),
    })
  : null;

const SECURITY_HEADERS = {
  "Content-Security-Policy":
    "default-src 'self'; connect-src 'self'; img-src 'self' data:; " +
    "style-src 'self'; script-src 'self'; base-uri 'none'; form-action 'none'; " +
    "frame-ancestors 'none'",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
};

function sendJson(response, status, body, headers = {}) {
  if (response.destroyed || response.writableEnded) return;
  response.writeHead(status, {
    ...SECURITY_HEADERS,
    "Cache-Control": "no-store",
    "Content-Type": "application/json; charset=utf-8",
    ...headers,
  });
  response.end(JSON.stringify(body));
}

const mcpRoute = createMcpHttpRoute({
  protocolHandler: mcpProtocol?.handler ?? ((request, response) => {
    sendJson(response, 503, { error: "mcp_not_configured" });
  }),
  token: mcpToken,
  identitySecret: mcpIdentitySecret,
});

function requestAbortSignal(request, response) {
  const controller = new AbortController();
  request.once("aborted", () => controller.abort());
  response.once("close", () => {
    if (!response.writableEnded) controller.abort();
  });
  return controller.signal;
}

function apiStatus(code, prefix) {
  if (code === `${prefix}_snapshot_expired`) return 410;
  if (code === `${prefix}_request_not_found`) return 404;
  if (code.endsWith("_result_too_large")) return 413;
  if (code.startsWith(`${prefix}_request_`) || code === "flame_work_cursor_invalid") return 400;
  return 503;
}

async function sendFile(response, filePath, cacheControl) {
  try {
    const info = await stat(filePath);
    if (!info.isFile()) throw new Error("not_file");
    response.writeHead(200, {
      ...SECURITY_HEADERS,
      "Cache-Control": cacheControl,
      "Content-Length": info.size,
      "Content-Type": mimeTypeForPath(filePath),
    });
    createReadStream(filePath).pipe(response);
  } catch {
    sendJson(response, 404, { error: "not_found" });
  }
}

function configurationStatus() {
  const missing = [];
  if (!databaseUrl) missing.push("SUPABASE_DB_URL");
  if (!validWorkspaceId) missing.push("SHERLOCK_WORKSPACE_ID");
  if (!validDashboardEmailDomain) missing.push("SHERLOCK_DASHBOARD_EMAIL_DOMAIN");
  if (!validMaxPeople) missing.push("SHERLOCK_DASHBOARD_MAX_PEOPLE");
  return missing.length === 0
    ? null
    : { status: "unavailable", reason: "configuration_missing", missing };
}

const portalEnabled = (process.env.SHERLOCK_E3_PORTAL ?? String(process.env.K_SERVICE === "sherlock-dashboard")) === "true";
const routePortal = portalEnabled
  ? await createBonapartePortal({
      portalDirectory: path.join(ROOT, "portal"),
      dashboardIndex: path.join(DIST, "index.html"),
      securityHeaders: SECURITY_HEADERS,
      origin: process.env.SHERLOCK_E3_PORTAL_ORIGIN ?? "https://bonaparte.e3g.ai",
      sendFile,
      sendJson,
    })
  : null;

const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? "/", "http://dashboard.internal");
  if (url.pathname === "/mcp") {
    await mcpRoute(request, response);
    return;
  }
  if (routePortal && await routePortal(request, url, response)) return;
  if (request.method !== "GET") {
    sendJson(response, 405, { error: "method_not_allowed" }, { Allow: "GET" });
    return;
  }

  // Cloud Run reserves paths ending in "z" on its public URLs, so /health is the same check.
  if (url.pathname === "/healthz" || url.pathname === "/health") {
    const invalid = configurationStatus();
    const receipt = invalid ?? cache.readiness();
    sendJson(response, receipt.status === "ok" ? 200 : 503, receipt);
    return;
  }

  if (url.pathname === "/api/dashboard-capabilities") {
    sendJson(response, 200, { history: Boolean(dailyReports), tokens: Boolean(localUsageFile) });
    return;
  }

  if (url.pathname === "/api/daily-reports") {
    if (!dailyReports) {
      sendJson(response, 404, { error: "daily_reports_disabled" });
      return;
    }
    const date = url.searchParams.get("date");
    if (date !== null && !isReportDate(date)) {
      sendJson(response, 400, { error: "daily_report_invalid_date" });
      return;
    }
    try {
      const dates = await dailyReports.dates();
      const selected = date ?? dates[0];
      const report = selected && dates.includes(selected) ? await dailyReports.read(selected) : null;
      if (selected && !report) {
        sendJson(response, 404, { error: "daily_report_not_found" });
        return;
      }
      const previousDate = report && priorReportDate(report.date);
      if (request.aborted || response.destroyed) return;
      const previous = dates.includes(previousDate)
        ? await dailyReports.read(previousDate).catch(() => null)
        : null;
      const hasFullDay = (value) => value && value.coverage?.capturedBuckets === 144 &&
        (value.coverage.evidence !== "production_timeline_mirror" ||
          value.people.every(person => person.capturedBuckets === 144));
      const previousTotals = hasFullDay(report) && hasFullDay(previous) ? previous.totals : null;
      sendJson(response, 200, { dates, report, previousTotals });
    } catch {
      sendJson(response, 503, { error: "daily_reports_unavailable" });
    }
    return;
  }

  if (url.pathname === "/api/local-token-usage") {
    if (!localUsageFile) {
      sendJson(response, 404, { error: "token_snapshot_unavailable" });
      return;
    }
    const date = url.searchParams.get("date");
    if (date !== null && !isReportDate(date)) {
      sendJson(response, 400, { error: "daily_report_invalid_date" });
      return;
    }
    try {
      const snapshots = JSON.parse(await readFile(localUsageFile, "utf8"));
      const snapshot = snapshots[date ?? "live"];
      if (!snapshot) {
        sendJson(response, 404, { error: "token_snapshot_unavailable" });
        return;
      }
      sendJson(response, 200, snapshot);
    } catch {
      sendJson(response, 503, { error: "token_snapshot_unavailable" });
    }
    return;
  }

  if (url.pathname === "/api/flame") {
    if (!source) {
      sendJson(response, 503, { error: "dashboard_not_configured" });
      return;
    }
    const signal = requestAbortSignal(request, response);
    try {
      const refresh = url.searchParams.get("refresh");
      const result = await cache.read({
        signal,
        forceRefresh: refresh === "force",
        waitForRefresh: refresh === "wait",
      });
      const authorizedResult = await authorizedFlameRepresentation(source, result, { signal });
      const representation = selectJsonRepresentation(
        authorizedResult,
        request.headers["accept-encoding"],
      );
      if (!representation) {
        sendJson(response, 406, { error: "not_acceptable" });
        return;
      }
      response.writeHead(200, {
        ...SECURITY_HEADERS,
        "Cache-Control": "private, no-store",
        ...flameRepresentationHeaders(representation, result.state),
      });
      response.end(representation.bytes);
    } catch (error) {
      const code = error instanceof FlameSourceError
        ? error.code
        : "flame_database_unavailable";
      if (code !== "flame_request_aborted" || !signal.aborted) {
        sendJson(response, code === "flame_refresh_throttled" ? 429 : 503, { error: code },
          code === "flame_refresh_throttled" ? { "Retry-After": "60" } : {});
      }
    }
    return;
  }

  if (url.pathname === "/api/provider-usage") {
    if (!providerUsageSource) { sendJson(response, 503, { error: "dashboard_not_configured" }); return; }
    const signal = requestAbortSignal(request, response);
    try { sendJson(response, 200, await providerUsageSource.fetchProviderUsage({ signal })); }
    catch (error) {
      if (!signal.aborted) sendJson(response, 503, { error: error instanceof FlameSourceError ? error.code : "flame_database_unavailable" });
    }
    return;
  }

  if (url.pathname === "/api/flame/freshness") {
    if (!source) {
      sendJson(response, 503, { error: "dashboard_not_configured" });
      return;
    }
    const signal = requestAbortSignal(request, response);
    try {
      const result = await freshnessCache.read({
        signal,
        waitForRefresh: url.searchParams.get("refresh") === "wait",
      });
      sendJson(response, 200, result.payload, {
        "X-Sherlock-Freshness-Cache": result.state,
      });
    } catch (error) {
      const code = error instanceof FlameSourceError
        ? error.code
        : "flame_database_unavailable";
      if (code !== "flame_request_aborted" || !signal.aborted) {
        sendJson(response, 503, { error: code });
      }
    }
    return;
  }

  if (url.pathname === "/api/flame/interval") {
    if (!source) {
      sendJson(response, 503, { error: "dashboard_not_configured" });
      return;
    }
    const signal = requestAbortSignal(request, response);
    try {
      sendJson(response, 200, await source.fetchInterval({
        personId: url.searchParams.get("personId") ?? "",
        start: url.searchParams.get("start") ?? "",
        snapshot: url.searchParams.get("snapshot") ?? "",
        signal,
      }));
    } catch (error) {
      const code = error instanceof FlameSourceError
        ? error.code
        : "flame_database_unavailable";
      if (code !== "flame_request_aborted") {
        sendJson(response, apiStatus(code, "flame_interval"), { error: code });
      }
    }
    return;
  }

  if (url.pathname === "/api/flame/work") {
    if (!source) {
      sendJson(response, 503, { error: "dashboard_not_configured" });
      return;
    }
    const signal = requestAbortSignal(request, response);
    try {
      sendJson(response, 200, await source.fetchWork({
        personId: url.searchParams.get("personId") ?? "",
        start: url.searchParams.get("start") ?? "",
        sessionId: url.searchParams.get("sessionId") ?? "",
        role: url.searchParams.get("role") ?? "",
        snapshot: url.searchParams.get("snapshot") ?? "",
        cursor: url.searchParams.get("cursor") ?? "",
        limit: url.searchParams.get("limit") ?? "",
        signal,
      }));
    } catch (error) {
      const code = error instanceof FlameSourceError
        ? error.code
        : "flame_database_unavailable";
      if (code !== "flame_request_aborted") {
        sendJson(response, apiStatus(code, "flame_work"), { error: code });
      }
    }
    return;
  }

  if (url.pathname === "/" || url.pathname === "/flame" || url.pathname === "/history") {
    await sendFile(response, path.join(DIST, "index.html"), "no-cache");
    return;
  }

  if (url.pathname.startsWith("/assets/")) {
    const assetRoot = path.resolve(DIST, "assets");
    const candidate = path.resolve(DIST, url.pathname.slice(1));
    if (!candidate.startsWith(`${assetRoot}${path.sep}`)) {
      sendJson(response, 404, { error: "not_found" });
      return;
    }
    await sendFile(response, candidate, "public, max-age=31536000, immutable");
    return;
  }

  sendJson(response, 404, { error: "not_found" });
});

server.listen(PORT, localMirror ? "127.0.0.1" : "0.0.0.0", () => {
  console.log(JSON.stringify({ event: "dashboard_listening", port: PORT }));
});

async function shutdown(signal) {
  console.log(JSON.stringify({ event: "dashboard_shutdown", signal }));
  const drained = new Promise((resolve) => server.close(resolve));
  await cache?.close();
  await freshnessCache?.close();
  await stopDailyReports?.();
  dailyReports?.close?.();
  await drained;
  await mcpProtocol?.close();
  await excerptAuditWriter?.close();
  await source?.close();
}

process.once("SIGINT", () => shutdown("SIGINT"));
process.once("SIGTERM", () => shutdown("SIGTERM"));
