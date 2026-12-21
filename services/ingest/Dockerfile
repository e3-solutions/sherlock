FROM denoland/deno:2.5.1

WORKDIR /app
COPY . .
RUN deno cache --config supabase/functions/sherlock-rollout-ingest/deno.json \
    services/ingest/main.ts

USER deno

ENV PORT=8080
EXPOSE 8080

CMD ["run", "--config", "supabase/functions/sherlock-rollout-ingest/deno.json", "--cached-only", "--allow-env", "--allow-net", "services/ingest/main.ts"]
