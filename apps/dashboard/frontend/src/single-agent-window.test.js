import { expect, it } from "vitest";
import { assessSingleAgentHour } from "../../src/shared/single-agent-window.js";

const solo = { agent: 1, activity: 1 };
const pair = { agent: 1, activity: 2 };
const busy = { agent: 1, activity: 3 };
const idle = { agent: 0, activity: 0 };

it("uses a strict majority of the last six completed buckets", () => {
  expect(assessSingleAgentHour([busy, solo, solo, pair, solo, idle, solo]))
    .toEqual({ soloMinutes: 40, peak: 2 });
  expect(assessSingleAgentHour([solo, solo, solo, pair, idle, idle])).toBeNull();
  expect(assessSingleAgentHour([solo, solo, solo, solo, solo])).toBeNull();
});

it("excludes hours with a larger parallel spike or insufficient primary Agent evidence", () => {
  expect(assessSingleAgentHour([solo, solo, solo, solo, idle, busy])).toBeNull();
  expect(assessSingleAgentHour([solo, solo, solo, { ...solo, automatedRuns: 1 }, idle, idle])).toBeNull();
  expect(assessSingleAgentHour([solo, solo, solo, { agent: 0, activity: 1 }, idle, idle])).toBeNull();
});
