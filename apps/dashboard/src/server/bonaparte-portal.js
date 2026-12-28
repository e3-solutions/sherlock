import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { dashboardExample } from "./bonaparte-example.js";
import { createBonaparteInteractions } from "./bonaparte-interactions.js";

const E3_WORKSPACE_PATH = "/dashboard/a9577d17-e511-441b-8cf7-9e935c94946b";
const LANDING_ASSET = /^\/landing\/(?:favicon\.png|demo\.css|example-banner\.css|(?:assets|__l5e\/assets-v1)\/(?:[\w-]+\/)*[\w.-]+)$/;

export async function createBonapartePortal({ portalDirectory, dashboardIndex, securityHeaders, origin, sendFile, sendJson }) {
  const [landing, dashboard] = await Promise.all([
    readFile(path.join(portalDirectory, "index.html"), "utf8"),
    readFile(dashboardIndex, "utf8"),
  ]);

  // The Lovable export contains a fixed set of inline hydration scripts.
  // Keep the live dashboard's stricter CSP and authorize only those bytes on this page.
  const scriptHashes = [...landing.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)]
    .filter(([, attributes, body]) => body && !/\bsrc\s*=/.test(attributes))
    .map(([, , body]) => `'sha256-${createHash("sha256").update(body).digest("base64")}'`);
  const landingHeaders = {
    ...securityHeaders,
    "Content-Security-Policy": securityHeaders["Content-Security-Policy"]
      .replace("style-src 'self';", "style-src 'self'; style-src-attr 'unsafe-inline';")
      .replace("script-src 'self';", `script-src 'self' ${scriptHashes.join(" ")};`),
  };
  const exampleDashboard = dashboard
    .replace("<title>Bonaparte</title>", "<title>Bonaparte Dashboard · Example</title>")
    .replace("</head>", '<link rel="stylesheet" href="/landing/example-banner.css">\n</head>')
    .replace(
      '<div id="root"></div>',
      '<aside class="example-banner"><a href="/">Bonaparte home</a><span>E3 workspace preview · Example data</span></aside><div id="root"></div>',
    );
  const handleInteraction = createBonaparteInteractions({ securityHeaders, origin });

  function sendPage(response, page, headers) {
    response.writeHead(200, {
      ...headers,
      "Cache-Control": "no-store",
      "Content-Type": "text/html; charset=utf-8",
    });
    response.end(page);
  }

  return async function routePortal(request, url, response) {
    if (await handleInteraction(request, url, response)) return true;
    if (request.method !== "GET") return false;
    const pathname = url.pathname;
    if (pathname === "/") {
      sendPage(response, landing, landingHeaders);
    } else if (pathname === "/dashboard" || pathname === "/dashboard/" || pathname === "/dashboard/history") {
      sendPage(response, exampleDashboard, securityHeaders);
    } else if (pathname.startsWith("/dashboard/api/")) {
      const exampleUrl = new URL(url);
      exampleUrl.pathname = pathname.slice("/dashboard".length);
      const example = dashboardExample(exampleUrl);
      sendJson(response, example ? 200 : 404, example ?? { error: "not_found" });
    } else if (pathname === E3_WORKSPACE_PATH || pathname === E3_WORKSPACE_PATH + "/" || pathname === E3_WORKSPACE_PATH + "/history") {
      await sendFile(response, dashboardIndex, "no-cache");
    } else if (pathname.startsWith(E3_WORKSPACE_PATH + "/api/")) {
      // Use the existing E3 handlers and their configured workspace.
      url.pathname = pathname.slice(E3_WORKSPACE_PATH.length);
      return false;
    } else if (LANDING_ASSET.test(pathname)) {
      await sendFile(response, path.join(portalDirectory, pathname.slice("/landing/".length)), "no-cache");
    } else {
      return false;
    }
    return true;
  };
}
