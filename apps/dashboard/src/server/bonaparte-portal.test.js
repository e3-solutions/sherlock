import { createServer } from "node:http";
import { afterEach, expect, test, vi } from "vitest";

import { createBonaparteInteractions } from "./bonaparte-interactions.js";

const origin = "https://bonaparte.e3g.ai";
const securityHeaders = { "Content-Security-Policy": "form-action 'none';" };
let server;

async function start() {
  const record = vi.fn();
  const handle = createBonaparteInteractions({ origin, securityHeaders, record });
  server = createServer(async (request, response) => {
    if (!await handle(request, new URL(request.url, origin), response)) {
      response.writeHead(404).end();
    }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  return { base: `http://127.0.0.1:${server.address().port}`, record };
}

afterEach(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  server = undefined;
});

test("shows the demo form and records validated contact information before redirecting", async () => {
  const { base, record } = await start();
  const page = await fetch(base + "/demo");
  expect(page.headers.get("content-security-policy")).toContain("form-action 'self'");
  expect(await page.text()).toContain('action="/demo"');
  const response = await fetch(base + "/demo", {
    method: "POST",
    redirect: "manual",
    headers: { Origin: origin },
    body: new URLSearchParams({ name: "Example Engineer", email: "Engineer@example.invalid", company: "Example" }),
  });
  expect(response.status).toBe(303);
  expect(response.headers.get("location")).toBe("/demo/received");
  expect(record).toHaveBeenCalledExactlyOnceWith({
    event: "bonaparte_demo_request", name: "Example Engineer", email: "engineer@example.invalid", company: "Example",
  });
});

test("records allowlisted CTA interactions without caller-supplied metadata", async () => {
  const { base, record } = await start();
  const post = (action, requestOrigin = origin) => fetch(base + "/landing/interactions", {
    method: "POST",
    headers: { Origin: requestOrigin, "Content-Type": "application/json" },
    body: JSON.stringify({ action, ignored: "contact@example.invalid" }),
  });
  expect((await post("dashboard_demo")).status).toBe(204);
  expect((await post("unknown")).status).toBe(400);
  expect((await post("request_demo", "https://other.example")).status).toBe(403);
  expect(record).toHaveBeenCalledExactlyOnceWith({ event: "bonaparte_cta", action: "dashboard_demo" });
});

test("rejects incomplete and oversized demo requests without recording a lead", async () => {
  const { base, record } = await start();
  const post = (name) => fetch(base + "/demo", {
    method: "POST", headers: { Origin: origin },
    body: new URLSearchParams({ name, email: "invalid" }),
  });
  expect((await post("Test")).status).toBe(400);
  expect((await post("x".repeat(9000))).status).toBe(413);
  expect(record).not.toHaveBeenCalled();
});
