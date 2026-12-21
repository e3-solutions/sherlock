const HOUR_BUCKETS = 6;

export function isSoloAgentBucket({ agent, activity, automatedRuns }) {
  return agent === 1 && activity === 1 && !automatedRuns;
}

/** Assess the last six completed ten-minute buckets. */
export function assessSingleAgentHour(buckets) {
  if (buckets.length < HOUR_BUCKETS) return null;
  const hour = buckets.slice(-HOUR_BUCKETS);
  const soloBuckets = hour.filter(isSoloAgentBucket).length;
  const peak = Math.max(...hour.map(({ activity }) => activity));
  return soloBuckets >= 4 && peak <= 2 ? { soloMinutes: soloBuckets * 10, peak } : null;
}

export function describeSingleAgentHour({ soloMinutes, peak }) {
  return `One Agent and no other sessions appeared in ${soloMinutes} minutes of the last hour. Peak observed sessions: ${peak}.`;
}

export function compareSoloAgentDay(a, b) {
  return (b.soloAgentMinutes ?? -1) - (a.soloAgentMinutes ?? -1) ||
    b.sessionMinutes - a.sessionMinutes ||
    b.activeMinutes - a.activeMinutes ||
    a.name.localeCompare(b.name);
}
