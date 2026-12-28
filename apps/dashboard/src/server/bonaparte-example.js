const intervalMs = 600_000;
const intervalsPerDay = 144;
const roles = ['agent', 'subagent', 'unclassified'];
const people = [
  ['alex', 'Alex Morgan', 'Investigate flaky checkout tests'],
  ['jamie', 'Jamie Chen', 'Isolate the checkout cart fixture'],
  ['jordan', 'Jordan Lee', 'Review retries on the order API'],
  ['sam', 'Sam Rivera', 'Verify checkout error states'],
  ['taylor', 'Taylor Brooks', 'Check parallel CI worker logs'],
];

const iso = (time) => new Date(time).toISOString();
const currentEnd = () => Math.floor((Date.now() - 90_000) / intervalMs) * intervalMs;

function createTimeline(end) {
  const start = end - intervalsPerDay * intervalMs;
  const roster = people.map(([id, name], personIndex) => {
    let activeSeconds = 0;
    let lastActivity = null;
    const total = [0, 0, 0];
    const buckets = Array.from({ length: intervalsPerDay }, (_, slot) => {
      const time = (slot + personIndex * 7) % 144;
      const active = (time >= 8 && time < 82 && time % 17 < 7) || time > 134 && time % 3 !== 0;
      if (!active) return [0, 0, 0, 0];
      const counts = [1, (slot + personIndex) % 3, Number(slot % 13 === 0)];
      for (const [index, count] of counts.entries()) total[index] += count;
      activeSeconds += intervalMs / 1000;
      lastActivity = iso(start + slot * intervalMs + 120_000);
      return [...counts, Number(slot % 3 === 0)];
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
  const person = timeline.people.find(entry => entry.id === personId);
  const start = query.get('start');
  const startMs = Date.parse(start);
  const slot = (startMs - Date.parse(timeline.start)) / intervalMs;
  if (!person || !Number.isInteger(slot) || slot < 0 || slot >= intervalsPerDay) return null;

  const counts = person.buckets[slot];
  const subject = people.find(([id]) => id === personId)[2];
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
      summary: role === 'agent' ? subject : `Example ${role} session`,
      pullRequest: null,
    };
  }));
  const prompts = counts[3] ? [{
    id: `${work[0].id}-prompt`,
    sessionId: work[0].sessionId,
    at: firstAt,
    content: subject + ' and record the result.',
    truncated: false,
  }] : [];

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
