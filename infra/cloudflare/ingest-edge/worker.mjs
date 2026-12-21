// Front door for ingest.sherlock.e3g.ai: forwards uploads to the Cloud Run service
// sherlock-ingest in GCP project e3-sherlock. See docs/gcp-hosting.md.
//
// Collectors store this address, so it must outlive any change of host behind it:
// to move ingest, change ORIGIN here and leave the machines alone.
const PATHS = /^\/(health|functions\/v1\/(sherlock-rollout-ingest|sherlock-collector-activity)(\/.*)?)$/;

function answer(status, code, message) {
  return Response.json({ error: { code, message } }, { status, headers: { "Cache-Control": "no-store" } });
}

export default {
  async fetch(request, env) {
    const incoming = new URL(request.url);
    if (!PATHS.test(incoming.pathname)) return answer(404, "not_found", "unknown path");
    const target = new URL(incoming.pathname + incoming.search, env.ORIGIN);
    try {
      const response = await fetch(new Request(target, request), { redirect: "manual" });
      const headers = new Headers(response.headers);
      headers.set("X-Sherlock-Origin", "gcp");
      return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
    } catch {
      // A collector keeps the batch and retries it on this status and code.
      return answer(503, "relay_unavailable", "the ingest service could not be reached; retry later");
    }
  },
};
