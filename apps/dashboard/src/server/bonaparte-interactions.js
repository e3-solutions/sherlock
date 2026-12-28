import { randomUUID } from "node:crypto";

const MAX_BODY_BYTES = 8192;
const CTA_ACTIONS = new Set(["request_demo", "dashboard_demo", "mcp_demo", "view_breakdown"]);
const invalidContact = "Enter your name and a valid work email, then try again.";

async function readBody(request) {
  let length = 0;
  const chunks = [];
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > MAX_BODY_BYTES) {
      request.resume();
      return null;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function reply(response, headers, status, body, type = "text/html; charset=utf-8") {
  if (response.destroyed || response.writableEnded) return;
  response.writeHead(status, {
    ...headers,
    "Content-Type": type,
    "Cache-Control": "no-store",
  });
  response.end(body);
}

function demoPage({ received = false, invalid = false } = {}) {
  const heading = received ? "Demo request received" : "Request a Bonaparte demo";
  const content = received ? `
    <p>We’ll follow up using the work email you provided.</p>
    <a class="form-button" href="/">Back to Bonaparte</a>` : `
    <p>Tell us where to reach you. We’ll follow up to find a time.</p>
    ${invalid ? `<p class="error" role="alert">${invalidContact}</p>` : ""}
    <form action="/demo" method="post">
      <label for="name">Name</label>
      <input id="name" name="name" autocomplete="name" required maxlength="120">
      <label for="email">Work email</label>
      <input id="email" name="email" type="email" autocomplete="email" required maxlength="254">
      <label for="company">Company <span>(optional)</span></label>
      <input id="company" name="company" autocomplete="organization" maxlength="160">
      <div hidden aria-hidden="true"><input name="website" tabindex="-1" autocomplete="off"></div>
      <button class="form-button" type="submit">Send demo request</button>
    </form>`;
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>${heading} · Bonaparte</title>
    <link rel="stylesheet" href="/landing/assets/fonts/fonts.css">
    <link rel="stylesheet" href="/landing/demo.css">
  </head>
  <body>
    <main class="demo-form">
      <a class="home-link" href="/">← Bonaparte</a>
      <h1>${heading}</h1>
      ${content}
    </main>
  </body>
</html>`;
}

function hasContact(value, limit) {
  return typeof value === "string" && value.length > 0 && value.length <= limit && !/[\x00-\x1f\x7f]/.test(value);
}

function contentType(request) {
  return request.headers["content-type"]?.split(";", 1)[0]?.trim();
}

function writeInteraction(entry) {
  const line = JSON.stringify({ severity: "INFO", interaction_id: randomUUID(), ...entry }) + "\n";
  return new Promise((resolve, reject) => {
    process.stdout.write(line, error => error ? reject(error) : resolve());
  });
}

export function createBonaparteInteractions({ securityHeaders, origin, record = writeInteraction }) {
  const headers = {
    ...securityHeaders,
    "Content-Security-Policy": securityHeaders["Content-Security-Policy"].replace("form-action 'none'", "form-action 'self'"),
    "Referrer-Policy": "same-origin",
  };

  return async function handleInteraction(request, url, response) {
    const pathname = url.pathname;
    const isDemo = pathname === "/demo";
    const isTracking = pathname === "/landing/interactions";
    if (request.method === "GET" && (isDemo || pathname === "/demo/received")) {
      reply(response, headers, 200, demoPage({ received: !isDemo }));
      return true;
    }
    if (request.method !== "POST" || (!isDemo && !isTracking)) return false;

    const expectedType = isDemo ? "application/x-www-form-urlencoded" : "application/json";
    if (request.headers.origin !== origin || contentType(request) !== expectedType) {
      reply(response, headers, 403, "", "text/plain; charset=utf-8");
      return true;
    }

    try {
      const body = await readBody(request);
      if (body === null) {
        reply(response, headers, 413, "", "text/plain; charset=utf-8");
        return true;
      }
      if (isTracking) {
        const action = JSON.parse(body)?.action;
        if (!CTA_ACTIONS.has(action)) {
          reply(response, headers, 400, "", "text/plain; charset=utf-8");
          return true;
        }
        await record({ event: "bonaparte_cta", action });
        reply(response, headers, 204, undefined, "text/plain; charset=utf-8");
        return true;
      }

      const form = new URLSearchParams(body);
      const name = form.get("name")?.trim();
      const email = form.get("email")?.trim().toLowerCase();
      const company = form.get("company")?.trim();
      if (form.get("website") || !hasContact(name, 120) || !hasContact(email, 254)
          || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || (company && !hasContact(company, 160))) {
        reply(response, headers, 400, demoPage({ invalid: true }));
        return true;
      }
      await record({ event: "bonaparte_demo_request", name, email, company: company || null });
      response.writeHead(303, { ...headers, "Cache-Control": "no-store", Location: "/demo/received" });
      response.end();
    } catch (error) {
      if (error instanceof SyntaxError && isTracking) {
        reply(response, headers, 400, "", "text/plain; charset=utf-8");
      } else {
        reply(response, headers, 503, "Please try again shortly.", "text/plain; charset=utf-8");
      }
    }
    return true;
  };
}
