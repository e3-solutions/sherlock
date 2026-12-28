import { expect, test } from 'vitest';

import { exampleActivity, examplePeople } from '../../portal/assets/example-activity.js';
import { dashboardExample } from './bonaparte-example.js';

function example(path, query) {
  const url = new URL(path, 'http://localhost');
  if (query) url.search = new URLSearchParams(query).toString();
  return dashboardExample(url);
}

test('shows distinct daily activity and serves matching evidence for each example bucket', () => {
  const timeline = example('/api/flame');
  const dayStart = Date.parse(timeline.start);
  const activeTimes = timeline.people.map(person => person.activeSeconds);
  const sessionTotals = timeline.people.map(person => person.total.reduce((sum, count) => sum + count, 0));
  expect(new Set(activeTimes).size).toBe(examplePeople.length);
  expect(new Set(sessionTotals).size).toBe(examplePeople.length);

  for (const { id, buckets } of timeline.people) {
    const person = examplePeople.findIndex(entry => entry.id === id);
    const records = exampleActivity.filter(record => record.person === person);
    expect(new Set(records.map(record => record.sessions)).size).toBeGreaterThan(1);
    for (const { slot, counts, title } of records) {
      const start = new Date(dayStart + slot * 600_000).toISOString();
      const frame = example('/api/flame/interval', { personId: id, snapshot: timeline.snapshot, start });
      expect(buckets[slot]).toEqual(counts);
      expect(['agent', 'subagent', 'unclassified'].map(role =>
        frame.work.filter(work => work.role === role).length,
      )).toEqual(counts.slice(0, 3));
      expect(frame.prompts).toHaveLength(counts[3]);
      expect(frame.work[0].summary).toBe(title);
    }
  }
});
