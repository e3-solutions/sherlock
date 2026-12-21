import type { ActivityQuery } from "../../supabase/functions/sherlock-collector-activity/index.ts";
import {
  edgeFunctionDatabaseClient,
} from "../../supabase/functions/sherlock-rollout-ingest/postgres.ts";

// The time the Supabase REST API gives the same call.
const STATEMENT_TIMEOUT = "8s";
export const ACTIVITY_DEADLINE_MS = 15_000;

type Connect = (
  databaseUrl: string,
) => Pick<ReturnType<typeof edgeFunctionDatabaseClient>, "begin" | "end">;

// Runs the same database function the Edge Function calls through the Supabase
// REST API. Its caller asks about once an hour, so each call has its own
// short-lived client and holds no connection in between.
export async function readActivityFromPostgres(
  databaseUrl: string,
  query: ActivityQuery,
  {
    connect = edgeFunctionDatabaseClient,
    deadlineMs = ACTIVITY_DEADLINE_MS,
  }: { connect?: Connect; deadlineMs?: number } = {},
): Promise<unknown> {
  const sql = connect(databaseUrl);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const reading = sql.begin(async (tx) => {
      await tx.unsafe(`set local statement_timeout = '${STATEMENT_TIMEOUT}'`);
      return await tx.unsafe(
        `select public.sherlock_collector_activity(
                  $1::timestamptz, $2::text[]) as activity`,
        // validRequest only lets UUIDs through, so they need no quoting.
        [query.since, `{${query.session_ids.join(",")}}`],
      );
    });
    reading.catch(() => undefined); // settles after end() when it loses
    const rows = await Promise.race([
      reading,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("activity query passed its deadline")),
          deadlineMs,
        );
      }),
    ]);
    return rows[0].activity;
  } catch (error) {
    // The caller only learns "unavailable"; the reason is for the logs.
    const { code, message } = error as { code?: unknown; message?: unknown };
    console.error(`collector activity read failed: ${code ?? message}`);
    throw error;
  } finally {
    clearTimeout(timer);
    sql.end({ timeout: 0 }).catch(() => undefined);
  }
}
