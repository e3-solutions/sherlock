import { functionHandlers, route } from "./server.ts";

const server = Deno.serve(
  { hostname: "0.0.0.0", port: Number(Deno.env.get("PORT") ?? 8080) },
  route(functionHandlers((name) => Deno.env.get(name))),
);

// Cloud Run allows about 10 seconds after SIGTERM. Uploads still running get
// that long to finish; a collector retries one that is cut off.
Deno.addSignalListener("SIGTERM", async () => {
  await server.shutdown();
  Deno.exit(0);
});
