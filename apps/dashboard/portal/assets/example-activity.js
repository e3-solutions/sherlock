const codex = 'GPT-5 Codex';
const sonnet = 'Claude Sonnet 4';

export const examplePeople = [
  { id: 'alex', name: 'Alex Morgan', role: 'Platform' },
  { id: 'sam', name: 'Sam Rivera', role: 'Frontend' },
  { id: 'jamie', name: 'Jamie Chen', role: 'Backend' },
  { id: 'taylor', name: 'Taylor Brooks', role: 'Infrastructure' },
  { id: 'jordan', name: 'Jordan Lee', role: 'Full stack' },
];

const checkoutEvidence = 'Tried waiting for order confirmation before asserting checkout success. The tests still flaked when run in parallel. Shared cart state may be leaking between workers.';
const fixtureEvidence = 'Created an isolated cart fixture for each worker instead of sharing one cart. Checkout tests passed three reruns in parallel. This is a useful next step, not a guarantee that every checkout flake is resolved.';

// Each block starts at its own 10-minute slot. Each slot lists agent,
// subagent, unclassified, and prompt counts in that order. Gaps are idle.
const workByPerson = [
  [
    [1, 'Review checkout failure traces', sonnet, [
      [1, 0, 0, 1], [1, 2, 0, 0], [2, 2, 0, 1], [2, 3, 0, 0],
      [1, 3, 1, 0], [1, 2, 0, 1], [1, 0, 0, 0],
    ]],
    [20, 'Compare isolated and parallel test runs', codex, [
      [1, 1, 0, 2], [2, 4, 0, 0], [2, 3, 0, 1], [2, 1, 0, 0], [1, 0, 0, 0],
    ]],
    [32, 'Trace checkout confirmation timing', sonnet, [
      [1, 0, 0, 1], [1, 2, 0, 0], [2, 4, 0, 1], [2, 3, 0, 0], [1, 3, 0, 0],
      [2, 2, 0, 1], [1, 1, 0, 0], [1, 0, 0, 0], [1, 0, 0, 0],
    ]],
    [54, 'Record the unstable runs', codex, [[1, 0, 0, 1], [1, 1, 0, 0]]],
    [132, 'Review checkout tests', sonnet, [[1, 0, 0, 1], [1, 0, 0, 0]]],
    [134, 'Investigate flaky checkout tests', sonnet, [[1, 2, 0, 1]], checkoutEvidence],
    [135, 'Inspect parallel test runs', sonnet, [[1, 1, 0, 0], [2, 2, 0, 0]]],
    [139, 'Review checkout findings', codex, [[1, 0, 0, 1]]],
  ],
  [
    [9, 'Check keyboard navigation in checkout', codex, [
      [1, 0, 0, 1], [1, 0, 0, 0], [1, 0, 0, 0], [1, 0, 0, 1], [1, 0, 0, 0],
    ]],
    [16, 'Refine inline form validation', codex, [
      [1, 0, 0, 2], [1, 0, 0, 0], [1, 1, 0, 0], [1, 0, 0, 0], [1, 0, 0, 1], [1, 0, 0, 0],
    ]],
    [34, 'Review checkout copy and layout', sonnet, [
      [1, 0, 0, 1], [1, 0, 0, 0], [1, 0, 0, 1], [1, 0, 0, 0],
    ]],
    [45, 'Verify checkout error states', codex, [
      [1, 0, 0, 1], [1, 1, 0, 0], [1, 0, 0, 0], [1, 0, 0, 1], [1, 0, 0, 0],
    ]],
    [125, 'Check the mobile layout', codex, [[1, 0, 0, 1], [1, 0, 0, 0], [1, 0, 0, 0]]],
    [142, 'Confirm the updated form labels', sonnet, [[1, 0, 0, 1], [1, 0, 0, 0]]],
  ],
  [
    [0, 'Read order API traces', sonnet, [[1, 0, 0, 1], [1, 1, 0, 0]]],
    [13, 'Compare cart fixture setup across workers', codex, [
      [1, 0, 0, 2], [2, 0, 0, 0], [1, 1, 0, 0], [1, 0, 0, 0], [1, 2, 0, 1], [2, 1, 0, 0],
    ]],
    [28, 'Review checkout database transactions', sonnet, [
      [1, 0, 0, 1], [1, 1, 0, 0], [2, 0, 0, 0], [1, 0, 1, 1], [1, 1, 0, 0],
      [1, 0, 0, 0], [1, 0, 0, 0],
    ]],
    [50, 'Draft worker-specific cart fixture changes', codex, [
      [1, 0, 0, 1], [2, 0, 0, 1], [2, 1, 0, 0], [1, 1, 0, 0], [1, 0, 0, 0], [1, 0, 0, 0],
    ]],
    [57, 'Check order rollback behavior', sonnet, [[1, 1, 0, 1], [1, 0, 0, 0], [1, 0, 0, 0]]],
    [132, 'Inspect the shared cart fixture', sonnet, [[1, 0, 0, 1], [1, 1, 0, 0]]],
    [136, 'Isolate the cart fixture', codex, [[1, 2, 0, 1]], fixtureEvidence],
    [137, 'Rerun checkout tests', codex, [[2, 1, 0, 0], [1, 0, 0, 0]]],
    [142, 'Record the parallel rerun results', codex, [[1, 0, 0, 1]]],
  ],
  [
    [7, 'Inspect CI runner scheduling', codex, [[1, 1, 0, 1], [2, 4, 1, 0], [1, 3, 0, 0]]],
    [25, 'Compare build cache misses', sonnet, [[1, 0, 1, 1], [2, 2, 0, 0]]],
    [47, 'Collect logs from parallel CI jobs', codex, [
      [1, 2, 0, 2], [2, 4, 1, 0], [2, 3, 0, 0], [1, 1, 0, 0],
    ]],
    [102, 'Review nightly runner logs', sonnet, [[1, 0, 1, 1], [1, 0, 0, 0]]],
    [121, 'Check queue wait under load', codex, [[2, 3, 0, 1], [1, 4, 0, 0], [1, 2, 0, 0]]],
    [139, 'Compare isolated worker logs', codex, [[1, 1, 0, 1], [2, 4, 0, 0], [1, 1, 0, 0]]],
  ],
  [
    [17, 'Review retry coverage on the order API', sonnet, [[1, 0, 0, 1], [1, 1, 0, 0], [1, 0, 0, 0]]],
    [27, 'Check integration test assertions', codex, [[1, 0, 0, 1], [2, 0, 1, 0], [1, 0, 0, 0]]],
    [38, 'Verify the order status contract', sonnet, [
      [1, 0, 0, 1], [1, 1, 0, 0], [1, 0, 0, 0], [2, 0, 0, 1], [1, 0, 0, 0],
    ]],
    [64, 'Review checkout coverage across services', codex, [
      [1, 1, 0, 1], [1, 0, 0, 0], [1, 2, 0, 0], [2, 0, 0, 1],
    ]],
    [72, 'Record an order retry regression case', codex, [[1, 0, 0, 1], [1, 1, 0, 0], [1, 0, 0, 0]]],
    [132, 'Review overnight integration results', sonnet, [[1, 0, 1, 1], [1, 0, 0, 0]]],
    [136, 'Document the remaining test gaps', codex, [[1, 1, 0, 1], [1, 0, 0, 0], [1, 0, 0, 0]]],
  ],
];

export const exampleActivity = workByPerson.flatMap((blocks, person) =>
  blocks.flatMap(([start, title, model, slots, excerpt]) =>
    slots.map((counts, offset) => {
      const [agents, subagents, unclassified, prompts] = counts;
      return {
        person, slot: start + offset, counts,
        sessions: agents + subagents + unclassified,
        subagents, unclassified, prompts, title, model, excerpt,
      };
    }),
  ),
);
