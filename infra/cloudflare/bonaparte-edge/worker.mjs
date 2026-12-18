// Front door for bonaparte.e3g.ai: forwards every request to the Cloud Run
// dashboard in GCP project e3-sherlock. See docs/gcp-hosting.md.
//
// Cloud Run reserves public paths that end in "z", so /healthz is sent to the
// app's identical /health route. Rollback: remove this Worker's route, and the
// proxied DNS record sends traffic back to the Railway service.
export default {
  async fetch(request, env) {
    const incoming = new URL(request.url);
    const target = new URL(env.ORIGIN);
    target.pathname = incoming.pathname === "/healthz" ? "/health" : incoming.pathname;
    target.search = incoming.search;
    const forwarded = new Request(target, request);
    forwarded.headers.set("X-Forwarded-Host", incoming.host);
    const response = await fetch(forwarded, { redirect: "manual" });
    const headers = new Headers(response.headers);
    headers.set("X-Sherlock-Origin", "gcp");
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  },
};
