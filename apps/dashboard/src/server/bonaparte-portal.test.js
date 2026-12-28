import { createServer } from "node:http";
import { afterEach, expect, test, vi } from "vitest";

import { createBonaparteInteractions } from "./bonaparte-interactions.js";

const origin = "https://bonaparte.e3g.ai";
const securityHeaders = { "Content-Security-Policy": "form-action 'none';" };
const exampleWebhook = "https://hooks.slack.com/services/T00000000/B00000000/example-placeholder";
let server;

async function start({ slackWebhookUrl = "", sendSlack = vi.fn() } = {}) {
  const record = vi.fn();
  const handle = createBonaparteInteractions({ origin, securityHeaders, record, slackWebhookUrl, sendSlack });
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
    event: "bonaparte_demo_request", interaction_id: expect.any(String),
    name: "Example Engineer", email: "engineer@example.invalid", company: "Example", test: false,
  });
});

test("links one labeled Slack alert to the recorded test submission without sending contact details", async () => {
  const sendSlack = vi.fn().mockResolvedValue(new Response("ok"));
  const { base, record } = await start({ slackWebhookUrl: exampleWebhook, sendSlack });
  const response = await fetch(base + "/demo", {
    method: "POST",
    redirect: "manual",
    headers: { Origin: origin },
    body: new URLSearchParams({
      name: "Example Engineer", email: "bonaparte-demo-test@example.invalid", company: "Example Company",
    }),
  });
  expect(response.status).toBe(303);
  expect(sendSlack).toHaveBeenCalledTimes(1);
  expect(record.mock.invocationCallOrder[0]).toBeLessThan(sendSlack.mock.invocationCallOrder[0]);
  const [request] = record.mock.calls[0];
  const [url, options] = sendSlack.mock.calls[0];
  expect(url).toBe(exampleWebhook);
  const message = JSON.parse(options.body);
  expect(message.text).toContain("[TEST] Bonaparte demo request");
  expect(decodeURIComponent(message.text)).toContain(`jsonPayload.interaction_id="${request.interaction_id}"`);
  expect(message.text).not.toMatch(/Example Engineer|Example Company|@example.invalid/);
  expect(record.mock.calls[1][0]).toMatchObject({
    event: "bonaparte_demo_slack_delivery", interaction_id: request.interaction_id, status: "delivered", test: true,
  });
});

test("preserves the demo receipt and records Slack delivery failure", async () => {
  const sendSlack = vi.fn().mockRejectedValue(new Error("Unavailable"));
  const { base, record } = await start({ slackWebhookUrl: exampleWebhook, sendSlack });
  const response = await fetch(base + "/demo", {
    method: "POST",
    redirect: "manual",
    headers: { Origin: origin },
    body: new URLSearchParams({ name: "Example Engineer", email: "engineer@example.invalid" }),
  });
  expect(response.status).toBe(303);
  expect(record.mock.calls[1][0]).toMatchObject({
    event: "bonaparte_demo_slack_delivery", status: "request_failed", severity: "WARNING", test: false,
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
