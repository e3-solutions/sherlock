-- The five live pg_cron jobs. Run on the target only at cutover, after the
-- subscription has stopped: they write to replicated tables, so running them
-- earlier conflicts with the rows still arriving.
-- The old sherlock-activity-reducer-every-minute job is left out on purpose; a
-- later migration removed it, and it is the only user of pg_net and Vault.
-- Run: ./run.sh target 07-cron-jobs.sql
do $$
begin
  if exists (select from pg_subscription s where s.subname = 'sherlock_move') then
    raise exception 'subscription sherlock_move still exists; finish cutover first';
  end if;
end $$;
select cron.schedule('sherlock-collector-commit-hours', '*/5 * * * *',
  $cron$ select telemetry.refresh_collector_commit_hours(); $cron$);
select cron.schedule('sherlock-usage-contributions', '* * * * *',
  $cron$ select analytics.refresh_usage_contributions(); $cron$);
select cron.schedule('sherlock-excerpt-read-retention', '17 3 * * *',
  $cron$ delete from sherlock_audit.excerpt_reads where read_at < now() - interval '1 year'; $cron$);
select cron.schedule('sherlock-usage-contribution-checks-full', '30 19 * * *',
  $cron$ set statement_timeout = '15min'; select analytics.run_usage_contribution_checks(true, 8); $cron$);
select cron.schedule('sherlock-usage-contribution-checks-gaps', '45 0-2,20-23 * * *',
  $cron$ set statement_timeout = '15min'; select analytics.run_usage_contribution_checks(false, 8); $cron$);
select jobname, schedule, username, active from cron.job order by 1;
