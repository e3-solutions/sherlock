import { exampleActivity, examplePeople } from '../../portal/assets/example-activity.js';

const intervalMs = 600_000;
const intervalsPerDay = 144;
const roles = ['agent', 'subagent', 'unclassified'];
const activityByPerson = examplePeople.map((_, person) =>
  new Map(exampleActivity.filter(record => record.person === person).map(record => [record.slot, record])),
);

const iso = (time) => new Date(time).toISOString();
const currentEnd = () => Math.floor((Date.now() - 90_000) / intervalMs) * intervalMs;

function createTimeline(end) {
  const start = end - intervalsPerDay * intervalMs;
  const roster = examplePeople.map(({ id, name }, personIndex) => {
    let activeSeconds = 0;
    let lastActivity = null;
    const total = [0, 0, 0];
    const buckets = Array.from({ length: intervalsPerDay }, (_, slot) => {
      const record = activityByPerson[personIndex].get(slot);
      if (!record) return [0, 0, 0, 0];
      for (const [index, count] of record.counts.slice(0, roles.length).entries()) total[index] += count;
      activeSeconds += intervalMs / 1000;
      lastActivity = iso(start + slot * intervalMs + 120_000);
      return record.counts;
    });
    return { id, name, activeSeconds, lastActivity, total, buckets };
  });
  return {
    start: iso(start),
    read: iso(Date.now()),
    snapshot: `example-${end}`,
    latest: roster.map(person => person.lastActivity).sort().at(-1),
    coverage: { evidence: 'observed_events', state: 'complete' },
    people: roster,
  };
}

function intervalEvidence(query) {
  const snapshot = query.get('snapshot') ?? '';
  const end = Number(/^example-(\d+)$/.exec(snapshot)?.[1]);
  const latestEnd = currentEnd();
  if (end !== latestEnd && end !== latestEnd - intervalMs) return null;
  const timeline = createTimeline(end);
  const personId = query.get('personId');
  const personIndex = examplePeople.findIndex(entry => entry.id === personId);
  const start = query.get('start');
  const startMs = Date.parse(start);
  const slot = (startMs - Date.parse(timeline.start)) / intervalMs;
  if (personIndex === -1 || !Number.isInteger(slot) || slot < 0 || slot >= intervalsPerDay) return null;

  const record = activityByPerson[personIndex].get(slot);
  if (!record) return { personId, start: iso(startMs), snapshot, work: [], prompts: [] };
  const { counts, title } = record;
  const firstAt = iso(startMs + 30_000);
  const lastAt = iso(startMs + 120_000);
  const work = roles.flatMap((role, roleIndex) => Array.from({ length: counts[roleIndex] }, (_, index) => {
    const id = `${personId}-${slot}-${role}-${index}`;
    return {
      id,
      sessionId: id,
      role,
      firstAt,
      lastAt,
      eventCount: 2,
      summary: title,
      pullRequest: null,
    };
  }));
  const prompts = Array.from({ length: record.prompts }, (_, index) => ({
    id: `${work[0].id}-prompt-${index}`,
    sessionId: work[0].sessionId,
    at: firstAt,
    content: index ? 'Record the outcome and any follow-up.' : title + '.',
    truncated: false,
  }));

  return { personId, start: iso(startMs), snapshot, work, prompts };
}

export function dashboardExample(url) {
  switch (url.pathname) {
    case '/api/dashboard-capabilities':
      return { history: false, tokens: false };
    case '/api/flame':
      return createTimeline(currentEnd());
    case '/api/flame/freshness': {
      const timeline = createTimeline(currentEnd());
      return {
        read: timeline.read,
        rawWatermark: timeline.latest,
        canonicalWatermark: timeline.latest,
        oldestPendingNormalize: null,
        pendingNormalize: 0,
        delayed: false,
        people: timeline.people.map(({ id, lastActivity }) => ({ id, lastActivity })),
      };
    }
    case '/api/flame/interval':
      return intervalEvidence(url.searchParams);
    case '/api/flame/work': {
      const frame = intervalEvidence(url.searchParams);
      const session = frame?.work.find(entry =>
        entry.sessionId === url.searchParams.get('sessionId') && entry.role === url.searchParams.get('role'));
      if (!session || url.searchParams.has('cursor')) return null;
      return {
        personId: frame.personId,
        start: frame.start,
        snapshot: frame.snapshot,
        workId: session.id,
        ...session,
        nextCursor: null,
        items: [
          { id: 'request', at: session.firstAt, role: 'user', content: session.summary + '.', truncated: false },
          { id: 'result', at: session.lastAt, role: 'assistant', content: 'This fictional session recorded the attempt for the next engineer.', truncated: false },
        ],
      };
    }
    default:
      return null;
  }
}
