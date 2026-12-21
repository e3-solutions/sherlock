import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import FlameGraph, {
  BucketCursor,
  BucketSummary,
  capActivityForDisplay,
  getAvailableChartWidth,
  getBucketCenterX,
  formatActiveTime,
  getActivityDisplayScale,
  rankPeople,
} from "./FlameGraph.jsx";
import { adaptFlamePayload, BUCKET_COUNT } from "./flame-data.js";

function emptyBuckets() {
  return Array.from({ length: BUCKET_COUNT }, () => [0, 0, 0, 0]);
}

function model() {
  const adaBuckets = emptyBuckets();
  adaBuckets[0] = [2, 1, 1, 3];
  adaBuckets[72] = [0, 0, 0, 2];
  adaBuckets[143] = [1, 0, 0, 0];

  return adaptFlamePayload({
    start: "2026-08-14T07:00:00.000Z",
    read: "2026-08-15T07:01:00.000Z",
    snapshot: "v1.snapshot-token",
    latest: "2026-08-15T06:50:00.000Z",
    coverage: {
      evidence: "observed_events",
      state: "partial",
      reason: "event_presence_not_continuous_attention",
    },
    people: [
      {
        id: "ada",
        name: "Ada Lovelace",
        activeSeconds: 1_200,
        lastActivity: "2026-08-15T06:56:00.000Z",
        total: [2, 1, 1],
        buckets: adaBuckets,
      },
      {
        id: "zero",
        name: "Zero Activity",
        activeSeconds: 0,
        lastActivity: null,
        total: [0, 0, 0],
        buckets: emptyBuckets(),
      },
    ],
  });
}

const chartBounds = {
  bottom: 82, height: 82, left: 0, right: 1008, top: 0, width: 1008,
  x: 0, y: 0, toJSON: () => ({}),
};

function conversationPage(request, { items, nextCursor }) {
  const start = request.searchParams.get("start");
  const sessionId = request.searchParams.get("sessionId");
  const role = request.searchParams.get("role");
  return {
    personId: request.searchParams.get("personId"),
    start,
    snapshot: request.searchParams.get("snapshot"),
    workId: `${sessionId}:${role}`,
    sessionId,
    role,
    firstAt: start,
    lastAt: new Date(Date.parse(start) + 2000).toISOString(),
    eventCount: 2,
    items,
    nextCursor,
  };
}

function turnPage(request, laterContent, nextCursor) {
  const later = request.searchParams.has("cursor");
  const start = request.searchParams.get("start");
  return {
    items: [{
      id: later ? "event-later" : "event-first",
      at: later ? new Date(Date.parse(start) + 2000).toISOString() : start,
      role: later ? "assistant" : "user",
      content: later ? laterContent : "First exact prompt",
      truncated: false,
    }],
    nextCursor: later ? null : nextCursor,
  };
}

function mockConversationPages(resolvePage) {
  const defaultFetch = vi.mocked(fetch).getMockImplementation();
  vi.mocked(fetch).mockImplementation((url, options) => {
    const request = new URL(url, "http://dashboard.test");
    if (request.pathname !== "/api/flame/work") return defaultFetch(url, options);
    const page = resolvePage(request);
    return Promise.resolve({
      ok: page.status == null,
      status: page.status,
      json: () => Promise.resolve(page.status == null ? conversationPage(request, page) : {
        error: page.error,
      }),
    });
  });
}

async function openConversation(props = {}) {
  const { container } = render(<FlameGraph data={model()} chartWidth={1008} {...props} />);
  const wrapper = container.querySelector(".flame-person .recharts-wrapper");
  vi.spyOn(wrapper, "getBoundingClientRect").mockReturnValue(chartBounds);
  fireEvent.click(wrapper, { clientX: 3, clientY: 34 });
  fireEvent.click(await screen.findByRole("button", { name: /First exact prompt/ }));
  await screen.findByText("Conversation");
}

describe("getAvailableChartWidth", () => {
  it("uses scrollbar-adjusted scrollport space beside the person rail", () => {
    expect(getAvailableChartWidth(1_440, 260)).toBe(1_180);
    expect(getAvailableChartWidth(1_425, 260)).toBe(1_165);
    expect(getAvailableChartWidth(320, 164)).toBe(156);
  });

  it("keeps the chart renderable when the rail consumes the measured width", () => {
    expect(getAvailableChartWidth(160, 164)).toBe(1);
  });
});

describe("formatActiveTime", () => {
  it.each([
    [0, "0m active"],
    [1, "<1m active"],
    [59, "<1m active"],
    [60, "1m active"],
    [3_599, "59m active"],
    [3_600, "1h active"],
    [3_660, "1h 1m active"],
    [13_320, "3h 42m active"],
    [86_400, "24h active"],
  ])("formats %i seconds as %s", (seconds, expected) => {
    expect(formatActiveTime(seconds)).toBe(expected);
  });
});

describe("rankPeople", () => {
  const bucket = (activity = 0, prompts = 0) => ({ activity, prompts });
  const people = [
    {
      id: "alpha", activeSeconds: 1_200, total: [3, 1, 0],
      buckets: [bucket(3, 2), bucket(1, 1)],
    },
    {
      id: "beta", activeSeconds: 600, total: [1, 5, 0],
      buckets: [bucket(6, 0), bucket(0, 8)],
    },
    {
      id: "gamma", activeSeconds: 1_800, total: [2, 0, 0],
      buckets: [bucket(2, 1), bucket(1, 0), bucket(1, 0)],
    },
  ];

  it.each([
    ["active-time", ["gamma", "alpha", "beta"]],
    ["work-volume", ["beta", "gamma", "alpha"]],
    ["peak-sessions", ["beta", "alpha", "gamma"]],
    ["prompts", ["beta", "alpha", "gamma"]],
    ["subagents", ["beta", "alpha", "gamma"]],
  ])("ranks descending by %s", (rankBy, expected) => {
    expect(rankPeople(people, rankBy).map(({ id }) => id)).toEqual(expected);
  });

  it("sorts by unrounded average rather than peak or volume, with inactive people last", () => {
    const sample = [
      { id: "idle", activeSeconds: 0, buckets: [bucket(0, 10)] },
      { id: "burst", activeSeconds: 1800, buckets: [bucket(6), bucket(1), bucket(1)] },
      { id: "steady", activeSeconds: 600, buckets: [bucket(3), bucket(0)] },
    ];
    expect(rankPeople(sample, "parallelism").map(person => person.id)).toEqual(["steady", "burst", "idle"]);
    // Both display 1.0×, but the extra session must still break the tie.
    const close = [0, 1].map(extra => ({
      id: extra, activeSeconds: 25 * 600,
      buckets: Array.from({ length: 25 }, (_, index) => bucket(index === 0 ? 1 + extra : 1)),
    }));
    expect(rankPeople(close, "parallelism").map(person => person.id)).toEqual([1, 0]);
    render(<FlameGraph data={model()} chartWidth={1008} rankBy="parallelism" />);
    expect(screen.getByText("Avg parallelism · 2.5×")).toBeVisible();
    expect(screen.getByText("Avg parallelism · No activity")).toBeVisible();
  });

  it("preserves API order for the roster option and for equal metrics", () => {
    expect(rankPeople(people, "roster")).toBe(people);
    expect(rankPeople([people[0], people[2]], "subagents").map(({ id }) => id))
      .toEqual(["alpha", "gamma"]);
    expect(people.map(({ id }) => id)).toEqual(["alpha", "beta", "gamma"]);
  });

  it("ranks measured token counts ahead of zero and unavailable usage", () => {
    const sample = [
      people[0],
      { ...people[1], observedTokens: { knownTokens: 0, partial: false } },
      { ...people[2], observedTokens: { knownTokens: 2100, partial: true } },
    ];
    expect(rankPeople(sample, "observed-tokens").map(({ id }) => id))
      .toEqual(["gamma", "beta", "alpha"]);
  });
});

describe("bucket hover geometry", () => {
  it("resolves exact bucket centers across the complete timeline", () => {
    expect(getBucketCenterX(0, 1008)).toBe(3.5);
    expect(getBucketCenterX(72, 1008)).toBe(507.5);
    expect(getBucketCenterX(143, 1008)).toBe(1004.5);
  });

  it("draws the guide through the indexed bucket center", () => {
    const { container } = render(
      <svg>
        <BucketCursor payloadIndex="72" left={0} top={10} width={1008} height={50} />
      </svg>,
    );
    const guide = container.querySelector(".flame-bucket-hover");

    expect(guide).toHaveAttribute("x1", "507.5");
    expect(guide).toHaveAttribute("x2", "507.5");
    expect(guide).toHaveAttribute("y1", "10");
    expect(guide).toHaveAttribute("y2", "60");
  });
});

describe("FlameGraph", () => {
  it("recognizes an isolated outlier when only two buckets have activity", () => {
    expect(getActivityDisplayScale([{
      buckets: [{ activity: 2 }, { activity: 800 }],
    }])).toBe(2);
  });

  it("caps mixed-role stacks proportionally and leaves normal buckets alone", () => {
    const extreme = { agent: 200, subagent: 600, unclassified: 0, activity: 800 };
    const capped = capActivityForDisplay(extreme, 8);
    expect([capped.chartAgent, capped.chartSubagent, capped.chartUnclassified]).toEqual([2, 6, 0]);
    expect(capped.isCapped).toBe(true);
    expect(extreme).toEqual({ agent: 200, subagent: 600, unclassified: 0, activity: 800 });
    expect(capActivityForDisplay({ agent: 2, subagent: 1, unclassified: 0, activity: 3 }, 8))
      .toMatchObject({ chartAgent: 2, chartSubagent: 1, chartUnclassified: 0, isCapped: false });
  });

  it("toggles between a shortened outlier bar and its full height without changing its count", () => {
    const data = model();
    data.people[0].buckets[1] = {
      ...data.people[0].buckets[1], subagent: 800, activity: 800,
    };
    data.people[0].buckets[2] = {
      ...data.people[0].buckets[2], agent: 2, activity: 2,
    };
    data.globalPeak = 800;

    expect(getActivityDisplayScale(data.people)).toBe(4);
    const capped = capActivityForDisplay(data.people[0].buckets[1], 4);
    expect(capped.chartSubagent).toBe(4);
    expect(capped.subagent).toBe(800);
    expect(capActivityForDisplay(data.people[0].buckets[1], 800).chartSubagent).toBe(800);
    const { container, rerender } = render(<FlameGraph data={data} chartWidth={1008} showFullScale={false} />);
    expect(container.querySelectorAll('[fill="var(--flame-capped)"]').length).toBeGreaterThan(0);
    expect(container.querySelector('[aria-label="Ada Lovelace activity timeline, 144 ten-minute buckets"]'))
      .toBeInTheDocument();
    rerender(<FlameGraph data={data} chartWidth={1008} showFullScale />);
    expect(container.querySelectorAll('[fill="var(--flame-capped)"]')).toHaveLength(0);
    expect(data.people[0].buckets[1].subagent).toBe(800);
  });

  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn((url) => {
      const request = new URL(url, "http://dashboard.test");
      const start = request.searchParams.get("start");
      const personId = request.searchParams.get("personId");
      const snapshot = request.searchParams.get("snapshot");
      if (request.pathname === "/api/flame/work") {
        const sessionId = request.searchParams.get("sessionId");
        const role = request.searchParams.get("role");
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({
            personId, start, snapshot, workId: `${sessionId}:${role}`, sessionId, role,
            firstAt: start,
            lastAt: new Date(Date.parse(start) + 3000).toISOString(),
            eventCount: 3,
            items: [
              {
                id: "event-1", at: start, role: "user",
                content: "First exact prompt", truncated: false,
              },
              {
                id: "event-2", at: new Date(Date.parse(start) + 2000).toISOString(),
                role: "assistant", content: "Ready to ship", truncated: true,
              },
            ],
            nextCursor: null,
          }),
        });
      }
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({
          personId,
          start,
          snapshot,
          work: [
            {
              id: "session-1:agent", sessionId: "session-1", role: "agent",
              firstAt: start, lastAt: new Date(Date.parse(start) + 3000).toISOString(),
              eventCount: 3, summary: "First exact prompt",
            },
            {
              id: "session-2:subagent", sessionId: "session-2", role: "subagent",
              firstAt: new Date(Date.parse(start) + 4000).toISOString(),
              lastAt: new Date(Date.parse(start) + 5000).toISOString(),
              eventCount: 1, summary: null,
              pullRequest: {
                number: 55,
                url: "https://github.com/e3-solutions/sherlock/pull/55",
              },
            },
            {
              id: "session-3:agent", sessionId: "session-3", role: "agent",
              firstAt: new Date(Date.parse(start) + 6000).toISOString(),
              lastAt: new Date(Date.parse(start) + 6000).toISOString(),
              eventCount: 1, summary: null,
            },
            {
              id: "session-4:unclassified", sessionId: "session-4", role: "unclassified",
              firstAt: new Date(Date.parse(start) + 7000).toISOString(),
              lastAt: new Date(Date.parse(start) + 7000).toISOString(),
              eventCount: 1, summary: null,
            },
          ],
          prompts: [
            {
              id: "native:prompt-1", sessionId: "session-1", at: start,
              content: "First exact prompt", truncated: false,
            },
            {
              id: "native:prompt-2", sessionId: "session-3",
              at: new Date(Date.parse(start) + 1000).toISOString(),
              content: "Second prompt excerpt", truncated: true,
            },
            {
              id: "native:prompt-3", sessionId: "session-4",
              at: new Date(Date.parse(start) + 2000).toISOString(),
              content: "Repeat the exact request", truncated: false,
            },
          ],
        }),
      });
    }));
  });

  afterEach(() => vi.unstubAllGlobals());

  it("renders every ordered bucket on a shared semantic time axis", () => {
    const { container } = render(
      <FlameGraph
        data={model()}
        chartWidth={1008}
        timelineMeta={<p>Through 12:10 PM · read 2m ago</p>}
      />,
    );

    expect(screen.getByLabelText("Code activity over the last 24 hours")).toBeInTheDocument();
    expect(container.querySelectorAll(".flame-time-axis time")).toHaveLength(13);

    const lanes = container.querySelectorAll(".flame-lane");
    expect(lanes).toHaveLength(2);
    expect([...lanes].map((lane) => lane.dataset.bucketCount)).toEqual(["144", "144"]);
    expect(lanes[0]).toHaveAttribute(
      "aria-label",
      "Ada Lovelace activity timeline, 144 ten-minute buckets",
    );
    expect(lanes[1]).toHaveAttribute(
      "aria-label",
      "Zero Activity activity timeline, 144 ten-minute buckets",
    );

    const axis = container.querySelector(".flame-time-axis");
    const peopleScroll = container.querySelector(".flame-people-scroll");
    expect(peopleScroll).toHaveAttribute("role", "region");
    expect(peopleScroll).toHaveAttribute("aria-label", "People activity timelines, 2 people");
    expect(peopleScroll).toHaveAttribute("tabindex", "0");
    expect(axis.parentElement).toHaveClass("flame-meta-row");
    expect(screen.getByText("Through 12:10 PM · read 2m ago").parentElement)
      .toHaveClass("flame-meta-rail");
    expect(peopleScroll.previousElementSibling).toBe(axis.parentElement);
    expect(peopleScroll).not.toContainElement(axis);
    expect(peopleScroll.querySelectorAll(".flame-person")).toHaveLength(2);
  });

  it("lets people be ranked by each observed activity metric", () => {
    const data = model();
    const ada = data.people[0];
    const zero = data.people[1];
    const promptLeader = {
      ...zero,
      id: "prompt-leader",
      name: "Prompt Leader",
      buckets: zero.buckets.map((point, index) => (
        index === 0 ? { ...point, prompts: 9 } : point
      )),
    };
    const subagentLeader = {
      ...zero,
      id: "subagent-leader",
      name: "Subagent Leader",
      activeSeconds: 600,
      total: [0, 7, 0],
      buckets: zero.buckets.map((point, index) => (
        index === 0 ? { ...point, subagent: 7, activity: 7 } : point
      )),
    };
    data.people = [ada, promptLeader, subagentLeader, zero];

    const view = render(<FlameGraph data={data} chartWidth={1008} />);
    const { container } = view;
    const names = () => [...container.querySelectorAll(".flame-person h2")]
      .map((heading) => heading.textContent);

    expect(names()).toEqual(["Subagent Leader", "Ada Lovelace", "Prompt Leader", "Zero Activity"]);

    view.rerender(<FlameGraph data={data} chartWidth={1008} rankBy="prompts" />);
    expect(names()[0]).toBe("Prompt Leader");

    view.rerender(<FlameGraph data={data} chartWidth={1008} rankBy="subagents" />);
    expect(names()[0]).toBe("Subagent Leader");

    view.rerender(<FlameGraph data={data} chartWidth={1008} rankBy="peak-sessions" />);
    expect(names()[0]).toBe("Subagent Leader");

    view.rerender(<FlameGraph data={data} chartWidth={1008} rankBy="active-time" />);
    expect(names()[0]).toBe("Ada Lovelace");
  });

  it("sizes both fixed axis and rows from the scrollbar-adjusted people scrollport", async () => {
    const observations = [];
    const observe = vi.fn();
    const disconnect = vi.fn();
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback) {
        this.callback = callback;
      }

      observe = (target) => {
        observe(target);
        observations.push({ callback: this.callback, target });
      };
      disconnect = disconnect;
    });

    const { container } = render(<FlameGraph data={model()} />);
    const peopleScroll = container.querySelector(".flame-people-scroll");
    Object.defineProperty(peopleScroll, "clientWidth", {
      configurable: true,
      value: 1_425,
    });

    const peopleObserver = observations.find(({ target }) => target === peopleScroll);
    expect(peopleObserver).toBeDefined();
    act(() => peopleObserver.callback());

    await waitFor(() => {
      expect(container.querySelector(".flame-time-axis")).toHaveStyle({ width: "1165px" });
      for (const lane of container.querySelectorAll(".flame-lane")) {
        expect(lane).toHaveStyle({ width: "1165px" });
      }
    });
    expect(observe).toHaveBeenCalledWith(peopleScroll);
    expect(disconnect).not.toHaveBeenCalled();
  });

  it("replaces role totals with accessible read-relative activity dots", () => {
    const { container } = render(<FlameGraph data={model()} chartWidth={1008} />);

    const active = screen.getByRole("img", {
      name: "Ada Lovelace: Active; activity observed in the last 10 minutes",
    });
    const inactive = screen.getByRole("img", {
      name: "Zero Activity: Inactive; no observed session evidence in the trailing 30 minutes",
    });

    expect(active).toHaveClass("flame-person-status--active");
    expect(active.parentElement).toHaveClass("flame-person-heading");
    expect(active.previousElementSibling).toHaveTextContent("Ada Lovelace");
    expect(active).toHaveAttribute(
      "title",
      expect.stringContaining("last 10 minutes"),
    );
    expect(inactive).toHaveClass("flame-person-status--inactive");
    expect(container.querySelector(".flame-totals")).toBeNull();
    expect(screen.queryByLabelText("Ada Lovelace totals")).not.toBeInTheDocument();
  });

  it("shows occupied time and session time beneath each person's name", () => {
    const { container } = render(<FlameGraph data={model()} chartWidth={1008} />);
    const rails = container.querySelectorAll(".flame-person-rail");

    expect(within(rails[0]).getByRole("heading", { name: "Ada Lovelace" }))
      .toBeInTheDocument();
    expect(within(rails[0]).getByLabelText(
      "20 minutes active in the last 24 hours",
    )).toHaveTextContent("20m active");
    expect(within(rails[0]).getByRole("button", { name: /Daily activity for Ada Lovelace.*50m estimated session time/ }))
      .toHaveTextContent("≈50m session time");
    expect(within(rails[1]).getByRole("heading", { name: "Zero Activity" }))
      .toBeInTheDocument();
    expect(within(rails[1]).getByLabelText(
      "0 minutes active in the last 24 hours",
    )).toHaveTextContent("0m active");
    expect(within(rails[1]).getByRole("button", { name: /Daily activity for Zero Activity.*0m estimated session time/ }))
      .toHaveTextContent("≈0m session time");
  });

  it("weights parallelism by active buckets and uses the highest hourly mean for scale", () => {
    const data = model();
    const person = data.people[0];
    // First hour has four sessions then one. Last hour has just one.
    person.buckets[1] = { ...person.buckets[1], agent: 1, activity: 1 };
    person.activeSeconds += 600;
    const { container } = render(<FlameGraph data={data} chartWidth={1008} />);
    fireEvent.pointerEnter(container.querySelector(".flame-person"), { pointerType: "mouse" });
    expect(screen.getByText("2.0× avg · 2.5× hourly max")).toBeVisible();
    const bars = screen.getByRole("img", { name: /^Average sessions per active/ });
    expect(bars.children[0].firstElementChild.style.height).toBe("100%");
    expect(bars.children[23].firstElementChild.style.height).toBe("40%");
  });

  it("moves the daily activity card between hovered rows without a click", () => {
    const { container } = render(<FlameGraph data={model()} chartWidth={1008} />);
    const [adaRow, zeroRow] = container.querySelectorAll(".flame-person");
    const toggle = screen.getByRole("button", { name: /Daily activity for Ada Lovelace/ });
    const breakdownName = "Daily activity breakdown for Ada Lovelace";
    expect(screen.queryByRole("region", { name: breakdownName })).not.toBeInTheDocument();

    fireEvent.pointerEnter(adaRow, { pointerType: "mouse" });
    const breakdown = within(screen.getByRole("region", { name: breakdownName }));
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(breakdown.getByText("Last 24 hours")).toBeVisible();
    expect(breakdown.getByRole("heading", { name: "Observed active hours" }).nextElementSibling)
      .toHaveTextContent("20m");
    const hourly = breakdown.getByRole("img", { name: "Hourly active minutes, with activity in 2 of 24 hourly blocks" });
    expect(hourly.children).toHaveLength(24);
    expect(hourly.children[0].firstElementChild.style.height).toBe(`${1 / 6 * 100}%`);
    expect(hourly.children[12].firstElementChild.style.height).toBe("0%");
    const parallel = breakdown.getByRole("img", { name: /^Average sessions per active/ });
    expect(parallel.children).toHaveLength(24);
    expect(parallel.children[0].firstElementChild.style.height).toBe("100%");
    expect(parallel.children[12].firstElementChild.style.height).toBe("0%");
    expect(parallel.children[23].firstElementChild.style.height).toBe("25%");
    expect(breakdown.getByText("2.5× avg · 4.0× hourly max")).toBeVisible();
    expect(breakdown.getByText("One observed session per bucket").nextElementSibling).toHaveTextContent("10m");
    expect(breakdown.getByText("Multiple observed sessions per bucket").nextElementSibling).toHaveTextContent("10m");
    expect(breakdown.getByRole("heading", { name: "≈50m session time" })).toBeInTheDocument();
    expect(breakdown.getByText("Agent", { exact: true }).nextElementSibling).toHaveTextContent("30m");
    expect(breakdown.getByText("Subagent", { exact: true }).nextElementSibling).toHaveTextContent("10m");
    expect(breakdown.getByText("Unclassified", { exact: true }).nextElementSibling).toHaveTextContent("10m");

    fireEvent.pointerEnter(zeroRow, { pointerType: "mouse" });
    fireEvent.pointerLeave(adaRow, { pointerType: "mouse" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("region", { name: breakdownName })).not.toBeInTheDocument();
    const zero = screen.getByRole("region", { name: "Daily activity breakdown for Zero Activity" });
    expect(within(zero).getByText("No activity")).toBeVisible();
    const idle = within(zero).getByRole("img", { name: /^Average sessions per active/ });
    expect([...idle.children].every(bar => bar.firstElementChild.style.height === "0%")).toBe(true);
    expect(within(zero).getByRole("heading", { name: "Observed active hours" }).nextElementSibling)
      .toHaveTextContent("0m");
    expect(container).not.toContainElement(zero);

    fireEvent.pointerLeave(zeroRow, { pointerType: "mouse" });
    expect(screen.queryByRole("region", { name: "Daily activity breakdown for Zero Activity" })).not.toBeInTheDocument();

    fireEvent.focus(toggle);
    fireEvent.pointerEnter(adaRow, { pointerType: "mouse" });
    fireEvent.pointerLeave(adaRow, { pointerType: "mouse" });
    expect(screen.getByRole("region", { name: breakdownName })).toBeInTheDocument();
    fireEvent.pointerEnter(zeroRow, { pointerType: "mouse" });
    fireEvent.pointerLeave(zeroRow, { pointerType: "mouse" });
    expect(screen.getByRole("region", { name: breakdownName })).toBeInTheDocument();
    fireEvent.keyDown(toggle, { key: "Escape" });
    expect(screen.queryByRole("region", { name: breakdownName })).not.toBeInTheDocument();
  });

  it("uses distinct solid role colors", () => {
    const { container } = render(<FlameGraph data={model()} chartWidth={1008} />);

    expect(screen.queryByText(/24H · 10M/)).not.toBeInTheDocument();
    expect(container.querySelectorAll("pattern")).toHaveLength(0);
    expect(container.querySelector('[fill="var(--flame-subagent)"]')).toBeInTheDocument();
    expect(container.querySelector('[fill="var(--flame-unclassified)"]')).toBeInTheDocument();
    expect(container.querySelectorAll(".flame-prompt-stem")).toHaveLength(2);
  });

  it("renders bucket-aligned prompt stems with globally consistent magnitude", () => {
    const data = model();
    const { container } = render(<FlameGraph data={data} chartWidth={1008} />);

    expect(data.people[0].buckets[72]).toMatchObject({ activity: 0, prompts: 2 });
    expect(data.people[1].buckets.every(({ activity, prompts }) => activity === 0 && prompts === 0)).toBe(true);
    expect(screen.getByRole("heading", { name: "Zero Activity" })).toBeInTheDocument();

    const stems = [...container.querySelectorAll(".flame-prompt-stem")];
    expect(stems).toHaveLength(2);
    expect(stems.map((stem) => stem.dataset.bucketIndex)).toEqual(["0", "72"]);
    expect(stems.map((stem) => stem.dataset.promptCount)).toEqual(["3", "2"]);
    expect(Number(stems[0].dataset.stemLength)).toBeGreaterThan(
      Number(stems[1].dataset.stemLength),
    );
    expect(Number(stems[1].dataset.stemLength)).toBeGreaterThanOrEqual(8);
    expect(stems[0].querySelector(".flame-prompt-stem__cap")).toHaveAttribute("r", "1.5");
    expect(container.querySelector('.flame-person[aria-labelledby] .flame-prompt-stem[data-bucket-index="143"]')).toBeNull();
  });

  it("exposes prompt counts to screen readers without adding competing tab stops", () => {
    render(<FlameGraph data={model()} chartWidth={1008} />);

    const threePrompts = screen.getByRole("img", { name: /Ada Lovelace.*3 prompts/ });
    const twoPrompts = screen.getByRole("img", { name: /Ada Lovelace.*2 prompts/ });
    const timeline = screen.getByRole("application", {
      name: "Ada Lovelace activity timeline",
    });

    expect(timeline).toHaveAttribute("tabindex", "0");
    expect(threePrompts).not.toHaveAttribute("tabindex");
    expect(twoPrompts).not.toHaveAttribute("tabindex");
    expect(threePrompts.querySelector("title")).toHaveTextContent("3 prompts");
  });

  it("provides exact local interval and counts in tooltip content", () => {
    const point = model().people[0].buckets[0];
    render(
      <BucketSummary point={point} />,
    );

    const tooltip = screen.getByRole("status");
    expect(tooltip).toHaveTextContent("4 observed sessions");
    expect(within(tooltip).getByText("Prompts").nextElementSibling).toHaveTextContent("3");
    expect(tooltip.querySelector("time")).toHaveAttribute(
      "datetime",
      new Date(point.startMs).toISOString(),
    );
  });

  it("explains a shortened bar while retaining its exact observed count", () => {
    const point = capActivityForDisplay({
      ...model().people[0].buckets[0], activity: 800, agent: 200, subagent: 600,
    }, 8);
    render(<BucketSummary point={point} />);

    const tooltip = screen.getByRole("status");
    expect(tooltip).toHaveTextContent("800 observed sessions");
    expect(tooltip).toHaveTextContent("Bar shortened to fit scale");
  });

  it("exposes the first bucket tooltip on keyboard focus and moves by bucket", async () => {
    const { container } = render(<FlameGraph data={model()} chartWidth={1008} />);
    const adaChart = container.querySelector('.flame-person [role="application"]');

    fireEvent.focus(adaChart);
    await waitFor(() => {
      expect(document.querySelector(".flame-bucket-summary")).toHaveTextContent("4 observed sessions");
    });

    fireEvent.keyDown(adaChart, { key: "ArrowRight" });
    await waitFor(() => {
      expect(document.querySelector(".flame-bucket-summary")).toHaveTextContent("0 observed sessions");
      expect(within(screen.getByRole("status")).getByText("Prompts").nextElementSibling).toHaveTextContent("0");
    });

    fireEvent.blur(adaChart);
    await waitFor(() => {
      expect(document.querySelector(".flame-bucket-summary")).not.toBeInTheDocument();
    });
  });

  it("keeps chart navigation keys from scrolling the people roster", () => {
    const { container } = render(<FlameGraph data={model()} chartWidth={1008} />);
    const roster = screen.getByRole("region", { name: "People activity timelines, 2 people" });
    const chart = container.querySelector('.flame-person [role="application"]');
    roster.scrollTop = 42;

    for (const key of ["ArrowLeft", "ArrowRight", "Home", "End"]) {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
      fireEvent(chart, event);
      expect(event.defaultPrevented).toBe(true);
      expect(roster.scrollTop).toBe(42);
    }
  });

  it("keeps pointer hover tied to the first and last bucket payloads", async () => {
    const { container } = render(<FlameGraph data={model()} chartWidth={1008} />);
    const lane = container.querySelector(".flame-person .flame-lane");
    const wrapper = lane.querySelector(".recharts-wrapper");
    const scroller = container.querySelector(".flame-people-scroll");
    const bounds = {
      bottom: 82,
      height: 82,
      left: 0,
      right: 1008,
      top: 0,
      width: 1008,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    };
    vi.spyOn(lane, "getBoundingClientRect").mockReturnValue(bounds);
    vi.spyOn(wrapper, "getBoundingClientRect").mockReturnValue(bounds);
    vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue({
      ...bounds,
      right: 320,
      width: 320,
    });
    Object.defineProperty(scroller, "clientWidth", { configurable: true, value: 320 });
    Object.defineProperty(scroller, "scrollWidth", { configurable: true, value: 1008 });
    scroller.scrollLeft = 37;

    fireEvent.mouseEnter(lane);
    fireEvent.mouseMove(wrapper, { clientX: 3, clientY: 34 });
    await waitFor(() => {
      expect(document.querySelector(".flame-bucket-summary")).toHaveTextContent("4 observed sessions");
      expect(within(screen.getByRole("status")).getByText("Prompts").nextElementSibling).toHaveTextContent("3");
    });
    expect(container.querySelector(".flame-bucket-hover")).toHaveAttribute("x1", "3.5");

    fireEvent.mouseMove(wrapper, { clientX: 1005, clientY: 41 });
    await waitFor(() => {
      expect(document.querySelector(".flame-bucket-summary")).toHaveTextContent("1 observed session");
      expect(within(screen.getByRole("status")).getByText("Prompts").nextElementSibling).toHaveTextContent("0");
    });
    expect(container.querySelector(".flame-bucket-hover")).toHaveAttribute("x1", "1004.5");
    expect(scroller.scrollLeft).toBe(37);
  });

  it("keeps only the current lane tooltip open and clears it on exit", async () => {
    const { container } = render(<FlameGraph data={model()} chartWidth={1008} />);
    const lanes = [...container.querySelectorAll(".flame-lane")];
    const wrappers = lanes.map((lane) => lane.querySelector(".recharts-wrapper"));
    const bounds = {
      bottom: 82,
      height: 82,
      left: 0,
      right: 1008,
      top: 0,
      width: 1008,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    };

    for (const lane of lanes) {
      vi.spyOn(lane, "getBoundingClientRect").mockReturnValue(bounds);
    }
    for (const wrapper of wrappers) {
      vi.spyOn(wrapper, "getBoundingClientRect").mockReturnValue(bounds);
    }

    fireEvent.mouseEnter(lanes[0]);
    fireEvent.mouseMove(wrappers[0], { clientX: 3, clientY: 34 });
    await waitFor(() => {
      expect(screen.getAllByRole("status")).toHaveLength(1);
      expect(screen.getByRole("region", { name: "Daily activity breakdown for Ada Lovelace" })).toContainElement(screen.getByRole("status"));
      expect(document.querySelectorAll(".flame-daily-activity")).toHaveLength(1);
      const roleTable = within(screen.getByRole("table", { name: "Activity by session role" }));
      const agent = within(roleTable.getByRole("row", { name: "Agent 2 30m" }));
      expect(agent.getAllByRole("cell").map((cell) => cell.textContent)).toEqual(["2", "30m"]);
    });

    fireEvent.mouseLeave(lanes[0]);
    fireEvent.mouseEnter(lanes[1]);
    fireEvent.mouseMove(wrappers[1], { clientX: 3, clientY: 34 });
    await waitFor(() => {
      expect(screen.getAllByRole("status")).toHaveLength(1);
      expect(screen.getByRole("region", { name: "Daily activity breakdown for Zero Activity" })).toContainElement(screen.getByRole("status"));
      expect(screen.queryByRole("region", { name: "Daily activity breakdown for Ada Lovelace" })).not.toBeInTheDocument();
    });

    fireEvent.mouseLeave(lanes[1]);
    await waitFor(() => {
      expect(screen.queryByRole("status")).not.toBeInTheDocument();
    });
  });

  it("opens observed interval details for the exact clicked bucket", () => {
    const { container } = render(<FlameGraph data={model()} chartWidth={1008} />);
    const lane = container.querySelector(".flame-person .flame-lane");
    const wrapper = lane.querySelector(".recharts-wrapper");
    const bounds = {
      bottom: 82,
      height: 82,
      left: 0,
      right: 1008,
      top: 0,
      width: 1008,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    };
    vi.spyOn(wrapper, "getBoundingClientRect").mockReturnValue(bounds);

    fireEvent.click(wrapper, { clientX: 3, clientY: 34 });

    const detail = screen.getByRole("complementary", { name: "Ada Lovelace" });
    expect(detail).toHaveTextContent(/Ada Lovelace.*\d{1,2}:\d{2}.*–.*\d{1,2}:\d{2}/);
    expect(detail).toHaveTextContent("4 observed sessions");
    expect(detail).toHaveTextContent("3 prompts");
    expect(detail).toHaveTextContent("Loading frame evidence");
    expect(detail).not.toHaveTextContent("Canonical observed evidence");
    expect(detail).not.toHaveTextContent("Latest API read");
    expect(lane).toHaveAttribute("data-selected-index", "0");
    expect(lane.closest(".flame-person")).toHaveAttribute("data-selected", "true");
    expect(lane.querySelector(".flame-bucket-selected")).not.toBeInTheDocument();
  });

  it("keeps canonical prompt counts while leading the frame with active work", async () => {
    const { container } = render(<FlameGraph data={model()} chartWidth={1008} />);
    const wrapper = container.querySelector(".flame-person .recharts-wrapper");
    vi.spyOn(wrapper, "getBoundingClientRect").mockReturnValue({
      bottom: 82, height: 82, left: 0, right: 1008, top: 0, width: 1008,
      x: 0, y: 0, toJSON: () => ({}),
    });

    fireEvent.click(wrapper, { clientX: 3, clientY: 34 });
    expect(screen.getByText("Loading frame evidence…")).toBeInTheDocument();

    const promptDisclosure = await screen.findByText("3 human prompts");
    const detail = screen.getByRole("complementary", { name: "Ada Lovelace" });
    expect(detail).not.toHaveTextContent("prompts recorded in this interval");
    expect(detail.querySelectorAll(".flame-detail__work li")).toHaveLength(2);
    expect(detail).not.toHaveTextContent("What happened");
    expect(promptDisclosure.closest("details")).not.toHaveAttribute("open");
    expect(detail).not.toHaveTextContent("Stored excerpt");
    expect(detail).toHaveTextContent("Active work");
    fireEvent.click(promptDisclosure);
    expect(promptDisclosure.closest("details")).toHaveAttribute("open");
    expect(screen.getByText("Second prompt excerpt")).toBeInTheDocument();
    expect(screen.getByText("Repeat the exact request")).toBeInTheDocument();
    expect(screen.getByText("Excerpt")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /First exact prompt/ })).toBeInTheDocument();
    const pullRequest = screen.getByRole("link", {
      name: "Open PR #55 on GitHub",
    });
    expect(pullRequest).toHaveAttribute(
      "href",
      "https://github.com/e3-solutions/sherlock/pull/55",
    );
    fireEvent.click(screen.getByRole("button", { name: /Subagent session/ }));
    await screen.findByText("Conversation");
    expect(screen.getByRole("link", { name: "Open PR #55 on GitHub" }))
      .toBeInTheDocument();
    expect(screen.queryByText("No submitted user message")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Back to frame" }));

    const workExpander = screen.getByRole("button", { name: "Show 2 more sessions" });
    expect(workExpander).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(workExpander);
    expect(workExpander).toHaveAttribute("aria-expanded", "true");
    expect(detail.querySelectorAll(".flame-detail__work li")).toHaveLength(4);
    expect(screen.getByText("Subagent session")).toBeInTheDocument();
    expect(screen.getByText("Agent session")).toBeInTheDocument();
    expect(fetch).toHaveBeenCalledWith(
      expect.stringContaining("/api/flame/interval?"),
      expect.objectContaining({ cache: "no-store", signal: expect.any(AbortSignal) }),
    );
  });

  it("removes a session PR link while refreshed snapshot evidence is pending or unmatched", async () => {
    const defaultFetch = vi.mocked(fetch).getMockImplementation();
    let refreshedInterval;
    vi.mocked(fetch).mockImplementation((url, options) => {
      if (String(url).includes("/api/flame/interval?") && String(url).includes("snapshot=v2.snapshot-token")) {
        refreshedInterval = defaultFetch(url, options).then(async (response) => {
          const payload = await response.json();
          return {
            ok: true,
            json: () => Promise.resolve({
              ...payload,
              work: payload.work.map((work) => ({ ...work, pullRequest: null })),
            }),
          };
        });
        return refreshedInterval;
      }
      return defaultFetch(url, options);
    });

    const data = model();
    const view = render(<FlameGraph data={data} chartWidth={1008} />);
    const wrapper = view.container.querySelector(".flame-person .recharts-wrapper");
    vi.spyOn(wrapper, "getBoundingClientRect").mockReturnValue(chartBounds);
    fireEvent.click(wrapper, { clientX: 3, clientY: 34 });
    fireEvent.click(await screen.findByRole("button", { name: /Subagent session/ }));
    expect(screen.getByRole("link", { name: "Open PR #55 on GitHub" })).toBeInTheDocument();

    view.rerender(<FlameGraph data={{ ...data, snapshot: "v2.snapshot-token" }} chartWidth={1008} />);

    expect(screen.queryByRole("link", { name: "Open PR #55 on GitHub" })).toBeNull();
    await act(() => refreshedInterval);
    fireEvent.click(screen.getByRole("button", { name: "Back to frame" }));
    await screen.findByText("3 human prompts");
    expect(screen.queryByRole("link", { name: "Open PR #55 on GitHub" })).toBeNull();
  });

  it("keeps prompt and stable work evidence visible when mutable role metadata is partial", async () => {
    const partialModel = model();
    partialModel.people[0].buckets[0].activity = 5;
    partialModel.people[0].buckets[0].agent = 3;
    const { container } = render(<FlameGraph data={partialModel} chartWidth={1008} />);
    const wrapper = container.querySelector(".flame-person .recharts-wrapper");
    vi.spyOn(wrapper, "getBoundingClientRect").mockReturnValue({
      bottom: 82, height: 82, left: 0, right: 1008, top: 0, width: 1008,
      x: 0, y: 0, toJSON: () => ({}),
    });

    fireEvent.click(wrapper, { clientX: 3, clientY: 34 });

    expect(await screen.findByText(
      /Some session-role evidence changed after this timeline snapshot/,
    )).toHaveAttribute("role", "status");
    expect(screen.getByText("Active work")).toBeInTheDocument();
    expect(screen.queryByText("What happened")).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it.each([
    ["flame_database_timeout", /Frame evidence took too long to load/],
    ["flame_interval_snapshot_expired", /timeline snapshot has expired/],
    ["flame_database_unavailable", /temporarily unavailable/],
  ])("explains interval failure %s", async (error, copy) => {
    vi.mocked(fetch).mockResolvedValue({
      ok: false,
      status: error.endsWith("snapshot_expired") ? 410 : 503,
      json: () => Promise.resolve({ error }),
    });
    const { container } = render(<FlameGraph data={model()} chartWidth={1008} />);
    const wrapper = container.querySelector(".flame-person .recharts-wrapper");
    vi.spyOn(wrapper, "getBoundingClientRect").mockReturnValue({
      bottom: 82, height: 82, left: 0, right: 1008, top: 0, width: 1008,
      x: 0, y: 0, toJSON: () => ({}),
    });

    fireEvent.click(wrapper, { clientX: 3, clientY: 34 });

    expect(await screen.findByRole("alert")).toHaveTextContent(copy);
  });

  it("refreshes the timeline instead of retrying an expired interval snapshot", async () => {
    vi.mocked(fetch).mockResolvedValue({
      ok: false,
      status: 410,
      json: () => Promise.resolve({ error: "flame_interval_snapshot_expired" }),
    });
    const onRefresh = vi.fn();
    const { container } = render(
      <FlameGraph data={model()} chartWidth={1008} onRefresh={onRefresh} />,
    );
    const wrapper = container.querySelector(".flame-person .recharts-wrapper");
    vi.spyOn(wrapper, "getBoundingClientRect").mockReturnValue({
      bottom: 82, height: 82, left: 0, right: 1008, top: 0, width: 1008,
      x: 0, y: 0, toJSON: () => ({}),
    });

    fireEvent.click(wrapper, { clientX: 3, clientY: 34 });
    fireEvent.click(await screen.findByRole("button", { name: "Refresh timeline" }));

    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("refreshes the timeline instead of retrying mismatched interval evidence", async () => {
    vi.mocked(fetch).mockImplementation((url) => {
      const request = new URL(url, "http://dashboard.test");
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({
          personId: request.searchParams.get("personId"),
          start: request.searchParams.get("start"),
          snapshot: request.searchParams.get("snapshot"),
          work: [],
          prompts: [],
        }),
      });
    });
    const onRefresh = vi.fn();
    const { container } = render(
      <FlameGraph data={model()} chartWidth={1008} onRefresh={onRefresh} />,
    );
    const wrapper = container.querySelector(".flame-person .recharts-wrapper");
    vi.spyOn(wrapper, "getBoundingClientRect").mockReturnValue({
      bottom: 82, height: 82, left: 0, right: 1008, top: 0, width: 1008,
      x: 0, y: 0, toJSON: () => ({}),
    });

    fireEvent.click(wrapper, { clientX: 3, clientY: 34 });
    fireEvent.click(await screen.findByRole("button", { name: "Refresh timeline" }));

    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("shows generic sessions directly while keeping prompt excerpts collapsed", async () => {
    const busyModel = model();
    busyModel.people[0].buckets[0].prompts = 7;
    Object.assign(busyModel.people[0].buckets[1], {
      activity: 4,
      agent: 2,
      subagent: 1,
      unclassified: 1,
      prompts: 7,
    });
    vi.mocked(fetch).mockImplementation((url) => {
      const request = new URL(url, "http://dashboard.test");
      const start = request.searchParams.get("start");
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({
          personId: request.searchParams.get("personId"),
          start,
          snapshot: request.searchParams.get("snapshot"),
          work: Array.from({ length: 4 }, (_, index) => ({
            id: `session-${index + 1}:agent`,
            sessionId: `session-${index + 1}`,
            role: "agent",
            firstAt: new Date(Date.parse(start) + index).toISOString(),
            lastAt: new Date(Date.parse(start) + index).toISOString(),
            eventCount: 1,
            summary: null,
          })),
          prompts: Array.from({ length: 7 }, (_, index) => ({
            id: `native:prompt-${index + 1}`,
            sessionId: `session-${(index % 4) + 1}`,
            at: new Date(Date.parse(start) + index).toISOString(),
            content: `Prompt ${index + 1}`,
            truncated: false,
          })),
        }),
      });
    });
    const { container } = render(<FlameGraph data={busyModel} chartWidth={1008} />);
    const wrapper = container.querySelector(".flame-person .recharts-wrapper");
    vi.spyOn(wrapper, "getBoundingClientRect").mockReturnValue({
      bottom: 82, height: 82, left: 0, right: 1008, top: 0, width: 1008,
      x: 0, y: 0, toJSON: () => ({}),
    });

    fireEvent.click(wrapper, { clientX: 3, clientY: 34 });
    expect(await screen.findAllByText("Agent session")).toHaveLength(4);
    expect(screen.getByText("7 human prompts").closest("details")).not.toHaveAttribute("open");
    expect(screen.queryByText("What happened")).not.toBeInTheDocument();

    const chart = screen.getByRole("application", { name: "Ada Lovelace activity timeline" });
    fireEvent.keyDown(chart, { key: "ArrowRight" });
    fireEvent.keyDown(chart, { key: "Enter" });
    expect(await screen.findAllByText("Agent session")).toHaveLength(4);
    expect(screen.queryByRole("button", { name: "Show 4 more sessions" })).not.toBeInTheDocument();
  });

  it("drills into a session conversation and returns to the frame", async () => {
    const { container } = render(<FlameGraph data={model()} chartWidth={1008} />);
    const wrapper = container.querySelector(".flame-person .recharts-wrapper");
    vi.spyOn(wrapper, "getBoundingClientRect").mockReturnValue({
      bottom: 82, height: 82, left: 0, right: 1008, top: 0, width: 1008,
      x: 0, y: 0, toJSON: () => ({}),
    });

    fireEvent.click(wrapper, { clientX: 3, clientY: 34 });
    const row = await screen.findByRole("button", { name: /First exact prompt/ });
    fireEvent.click(row);

    expect(screen.getByText("Loading session evidence…")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText("Conversation")).toBeInTheDocument());
    expect(document.querySelector('.flame-detail__items li[data-role="user"]')).toHaveTextContent("user");
    expect(document.querySelector('.flame-detail__items li[data-role="assistant"]')).toHaveTextContent("assistant");
    expect(screen.getAllByText("First exact prompt")).toHaveLength(1);
    expect(screen.queryByText("Prompt in this frame")).not.toBeInTheDocument();
    expect(screen.getByText("Ready to ship")).toBeInTheDocument();
    expect(screen.getByText("Truncated")).toBeInTheDocument();
    expect(screen.getByText(/File-touch evidence is unavailable/)).toBeInTheDocument();
    expect(screen.getByText("Evidence limits").closest("details")).not.toHaveAttribute("open");
    expect(fetch).toHaveBeenCalledWith(
      expect.stringMatching(/\/api\/flame\/work\?.*sessionId=session-1.*role=agent/),
      expect.objectContaining({ cache: "no-store", signal: expect.any(AbortSignal) }),
    );

    const backButton = screen.getByRole("button", { name: "Back to frame" });
    expect(backButton.querySelector("svg")).toBeInTheDocument();
    fireEvent.click(backButton);
    expect(await screen.findByRole("button", { name: /First exact prompt/ })).toBeInTheDocument();
  });

  it("returns to the refreshed frame when a selected session is no longer present", async () => {
    const defaultFetch = vi.mocked(fetch).getMockImplementation();
    vi.mocked(fetch).mockImplementation((url, options) => {
      const request = new URL(url, "http://dashboard.test");
      if (request.pathname !== "/api/flame/work") return defaultFetch(url, options);
      return Promise.resolve({
        ok: false,
        status: 404,
        json: () => Promise.resolve({ error: "flame_work_request_not_found" }),
      });
    });
    const onRefresh = vi.fn();
    const { container } = render(
      <FlameGraph data={model()} chartWidth={1008} onRefresh={onRefresh} />,
    );
    const wrapper = container.querySelector(".flame-person .recharts-wrapper");
    vi.spyOn(wrapper, "getBoundingClientRect").mockReturnValue({
      bottom: 82, height: 82, left: 0, right: 1008, top: 0, width: 1008,
      x: 0, y: 0, toJSON: () => ({}),
    });

    fireEvent.click(wrapper, { clientX: 3, clientY: 34 });
    fireEvent.click(await screen.findByRole("button", { name: /First exact prompt/ }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "This session is no longer present in the selected snapshot.",
    );
    fireEvent.click(screen.getByRole("button", { name: "Refresh timeline" }));

    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Active work")).toBeInTheDocument();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("loads later conversation turns", async () => {
    mockConversationPages((request) => turnPage(request, "Later assistant turn", "next-page"));
    await openConversation();
    fireEvent.click(screen.getByRole("button", { name: "Load more session evidence" }));

    expect(await screen.findByText("Later assistant turn")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Load more session evidence" })).not.toBeInTheDocument();
  });

  it("retains loaded turns and retries a transient later-page failure with the same cursor", async () => {
    let laterPageAttempts = 0;
    mockConversationPages((request) => {
      const cursor = request.searchParams.get("cursor");
      if (cursor && ++laterPageAttempts === 1) {
        return { status: 503, error: "flame_database_unavailable" };
      }
      return turnPage(request, "Recovered later turn", "retry-this-cursor");
    });
    await openConversation();
    fireEvent.click(screen.getByRole("button", { name: "Load more session evidence" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Session evidence is temporarily unavailable. Try again.",
    );
    expect(screen.getByText("First exact prompt")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Load more session evidence" }))
      .not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));

    expect(await screen.findByText("Recovered later turn")).toBeInTheDocument();
    expect(screen.getByText("First exact prompt")).toBeInTheDocument();
    const laterPageUrls = vi.mocked(fetch).mock.calls
      .map(([url]) => String(url))
      .filter((url) => url.includes("cursor="));
    expect(laterPageUrls).toHaveLength(2);
    expect(laterPageUrls.every((url) => url.includes("cursor=retry-this-cursor"))).toBe(true);
  });

  it("retains loaded turns and offers timeline refresh for an expired later page", async () => {
    mockConversationPages((request) => {
      if (request.searchParams.has("cursor")) {
        return { status: 410, error: "flame_work_snapshot_expired" };
      }
      return turnPage(request, null, "expired-cursor");
    });
    const onRefresh = vi.fn();
    await openConversation({ onRefresh });
    fireEvent.click(screen.getByRole("button", { name: "Load more session evidence" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "This timeline snapshot has expired. Refresh the timeline to load session evidence.",
    );
    expect(screen.getByText("First exact prompt")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Refresh timeline" }));

    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes("cursor=")))
      .toHaveLength(1);
  });

  it("exposes stale state without replacing the last-good graph", () => {
    const { container } = render(<FlameGraph data={model()} chartWidth={1008} stale />);

    expect(container.querySelector(".flame-graph")).toHaveAttribute("data-state", "stale");
    expect(screen.getByRole("heading", { name: "Ada Lovelace" })).toBeInTheDocument();
  });
});

describe("recovered timing evidence",()=>{
 afterEach(()=>vi.unstubAllGlobals());
 it.each([["completed_turn_interval", /Recorded turn timing/], ["observed_ongoing_turn_interval", /Recorded ongoing turn window/]])("shows %s without inventing transcript events or opening unavailable detail",async(evidenceSource,label)=>{
  const data=model();data.people[0].buckets[0].prompts=0;
  const fetchMock=vi.fn(async(url)=>{const u=new URL(url,"http://dashboard.test");const start=u.searchParams.get("start");return {ok:true,json:async()=>({personId:u.searchParams.get("personId"),start,snapshot:u.searchParams.get("snapshot"),work:[{id:"recovery:worker",sessionId:"worker",role:"subagent",firstAt:start,lastAt:new Date(Date.parse(start)+599999).toISOString(),eventCount:null,summary:"Recovered cloud turn activity",evidenceSource}],prompts:[]})};});
  vi.stubGlobal("fetch",fetchMock);
  const {container}=render(<FlameGraph data={data} chartWidth={1008}/>);
  const wrapper=container.querySelector(".flame-person .recharts-wrapper");vi.spyOn(wrapper,"getBoundingClientRect").mockReturnValue(chartBounds);fireEvent.click(wrapper,{clientX:3,clientY:34});
  const row=await screen.findByRole("button",{name:/Recovered cloud turn activity/});expect(row).toBeDisabled();expect(screen.getByText(label)).toBeInTheDocument();fireEvent.click(row);expect(fetchMock.mock.calls.some(([url])=>String(url).includes("/api/flame/work"))).toBe(false);expect(screen.queryByText("Recovered cloud usage")).not.toBeInTheDocument();
 });
});

it("labels automated activity in the tooltip without claiming human prompts", () => {
  const point = { ...model().people[0].buckets[0], prompts: 0, automatedRuns: 2 };
  render(<BucketSummary point={point} />);
  expect(within(screen.getByRole("status")).getByText("Automated runs").nextElementSibling).toHaveTextContent("2");
  expect(within(screen.getByRole("status")).getByText("Prompts").nextElementSibling).toHaveTextContent("0");
  expect(screen.getByRole("status")).toHaveTextContent("4 observed sessions");
});
