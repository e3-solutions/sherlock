import { handle as handleActivity } from "../../supabase/functions/sherlock-collector-activity/index.ts";
import { workspaceRoutingConfig } from "../../supabase/functions/sherlock-rollout-ingest/attribution.ts";
import {
  handleRequest as handleIngest,
  INGEST_MEMORY_BUDGET_BYTES,
  ingestDatabasePoolMax,
  ingestDatabaseUrl,
  ingestStorage,
} from "../../supabase/functions/sherlock-rollout-ingest/index.ts";
import { MemoryBudget } from "../../supabase/functions/sherlock-rollout-ingest/memory_budget.ts";
import { readActivityFromPostgres } from "./activity.ts";

type Environment = (name: string) => string | undefined;
type Handler = (request: Request) => Promise<Response>;

// Where Supabase serves its functions; collectors have these URLs saved.
const FUNCTIONS_PREFIX = "/functions/v1/";
const MIB = 1024 * 1024;

function json(status: number, value: unknown): Response {
  return Response.json(value, {
    status,
    headers: { "Cache-Control": "no-store" },
  });
}

function memoryBudgetBytes(environment: Environment): number {
  const value = environment("SHERLOCK_INGEST_MEMORY_BUDGET_MIB");
  if (!value) return INGEST_MEMORY_BUDGET_BYTES;
  const mebibytes = Number(value);
  if (!Number.isSafeInteger(mebibytes) || mebibytes < 24) {
    throw new Error("SHERLOCK_INGEST_MEMORY_BUDGET_MIB must be at least 24");
  }
  return mebibytes * MIB;
}

// Both functions, by name. An Edge Function reports a bad setting on each
// request; here it stops the start, so Cloud Run keeps the old revision.
export function functionHandlers(
  environment: Environment,
): Record<string, Handler> {
  const databaseUrl = ingestDatabaseUrl(environment);
  ingestDatabasePoolMax(environment);
  ingestStorage(environment);
  workspaceRoutingConfig(
    environment("SHERLOCK_E3_WORKSPACE_ID") ?? "",
    environment("SHERLOCK_SIXTYFOUR_WORKSPACE_ID") ?? "",
  );
  if (
    !/^[0-9a-f]{64}$/.test(
      environment("SHERLOCK_COLLECTOR_ACTIVITY_TOKEN_SHA256") ?? "",
    )
  ) {
    throw new Error(
      "SHERLOCK_COLLECTOR_ACTIVITY_TOKEN_SHA256 must be a SHA-256 digest",
    );
  }
  const memoryBudget = new MemoryBudget(memoryBudgetBytes(environment));
  return {
    "sherlock-rollout-ingest": (request) =>
      handleIngest(request, { environment, memoryBudget }),
    "sherlock-collector-activity": (request) =>
      handleActivity(
        request,
        environment,
        fetch,
        Date.now,
        (query) => readActivityFromPostgres(databaseUrl, query),
      ),
  };
}

// Does what the Supabase gateway does for these functions. Both have
// verify_jwt = false, so it checks no Authorization or apikey header: each
// function gets every method and any path below its name, and authenticates
// the request itself.
export function route(handlers: Record<string, Handler>): Handler {
  const answer = dispatch(handlers);
  return async (request) => {
    const response = await answer(request);
    await discardUnreadBody(request);
    return response;
  };
}

// Answering before the body has arrived closes the connection, and the
// collector then sees a broken pipe instead of, say, 413 payload_too_large,
// and retries that batch for ever. Cloud Run bounds the body at 32 MiB.
async function discardUnreadBody(request: Request): Promise<void> {
  if (!request.body || request.bodyUsed) return;
  try {
    await request.body.pipeTo(new WritableStream());
  } catch {
    // The client went away; there is nobody to answer.
  }
}

function dispatch(handlers: Record<string, Handler>): Handler {
  return async (request) => {
    const { pathname } = new URL(request.url);
    if (pathname === "/health") {
      return request.method === "GET" || request.method === "HEAD"
        ? json(200, { status: "ok" })
        : json(405, { error: "method_not_allowed" });
    }
    if (pathname.startsWith(FUNCTIONS_PREFIX)) {
      const name = pathname.slice(FUNCTIONS_PREFIX.length).split("/", 1)[0];
      if (Object.hasOwn(handlers, name)) return await handlers[name](request);
    }
    return json(404, {
      code: "NOT_FOUND",
      message: "Requested function was not found",
    });
  };
}
