import { mSource } from "gt-react";
import type { AnyRouter } from "@tanstack/react-router";
import {
  EnvironmentId,
  ProjectId,
  type PullRequestRef,
  type PullRequestReviewGuideResult,
} from "@t3tools/contracts";
import { Effect } from "effect";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { guideRunKey, useGuideRunStore } from "./guideRunStore";
import { startGuideRunNotifications } from "./PullRequestGuideRunCoordinator";

const guides = vi.hoisted(() => ({
  family: null as unknown as (key: string) => unknown,
  notificationMode: "notifications-and-sound" as
    | "off"
    | "notifications"
    | "sound"
    | "notifications-and-sound",
  notificationEvents: "all" as "all" | "needs-me",
  sound: vi.fn(),
  toast: vi.fn(),
}));
vi.mock(import("~/hooks/useSettings"), async (original) => ({
  ...(await original()),
  getClientSettings: (() => ({
    notificationMode: guides.notificationMode,
    notificationEvents: guides.notificationEvents,
  })) as never,
}));
vi.mock(import("~/threadNotifications"), async (original) => ({
  ...(await original()),
  playNotificationSound: guides.sound,
}));
vi.mock(import("../../ui/toast"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    toastManager: {
      ...actual.toastManager,
      add: guides.toast as never,
    },
  };
});
vi.mock(import("~/state/pullRequests"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    pullRequestEnvironment: {
      ...actual.pullRequestEnvironment,
      reviewGuide: ((target: { environmentId: string; input: PullRequestRef }) =>
        guides.family(`${target.environmentId}:${target.input.number}`)) as never,
    },
  };
});

const guideAtom = Atom.family((_key: string) =>
  Atom.make<AsyncResult.AsyncResult<PullRequestReviewGuideResult, never>>(AsyncResult.initial()),
);
guides.family = guideAtom;

const environmentId = EnvironmentId.make("env-1");
function reference(number: number): PullRequestRef {
  return { projectId: ProjectId.make("project-1"), repository: "acme/app", number };
}
const running = {
  guide: null,
  run: { _tag: "Running" },
} as unknown as PullRequestReviewGuideResult;
const idle = { guide: null, run: null } as unknown as PullRequestReviewGuideResult;

function setup() {
  vi.clearAllMocks();
  guides.notificationMode = "notifications-and-sound";
  guides.notificationEvents = "all";
  useGuideRunStore.setState({ watches: {} });
  const registry = AtomRegistry.make();
  const refresh = vi.spyOn(registry, "refresh");
  const refreshed = () =>
    refresh.mock.calls.flatMap(([atom]) =>
      [1, 2].filter((number) => atom === guideAtom(`${environmentId}:${number}`)).map(String),
    );
  const stop = startGuideRunNotifications(
    registry,
    { navigate: vi.fn() } as unknown as AnyRouter,
    mSource,
  );
  const watch = (number: number, since = 0) =>
    useGuideRunStore.getState().watch({
      environmentId,
      reference: reference(number),
      title: null,
      previousGuideAt: null,
      previousFailedAt: null,
      since,
    });
  return { registry, refreshed, stop, watch };
}

it("polls each watched run once, however often the watches change", () => {
  using _timers = { [Symbol.dispose]: () => vi.useRealTimers() };
  vi.useFakeTimers();
  const { registry, refreshed, stop, watch } = setup();
  registry.set(guideAtom(`${environmentId}:1`), AsyncResult.success(running));
  registry.set(guideAtom(`${environmentId}:2`), AsyncResult.success(running));
  watch(1);
  watch(2);
  vi.advanceTimersByTime(5_000);
  expect(refreshed().toSorted()).toEqual(["1", "2"]);
  stop();
});

it("does not report the previous run's failure when a Running answer starts a watch", () => {
  using _timers = { [Symbol.dispose]: () => vi.useRealTimers() };
  vi.useFakeTimers();
  const { registry, stop } = setup();
  const atom = guideAtom(`${environmentId}:1`);
  const key = guideRunKey(environmentId, reference(1));
  registry.set(
    atom,
    AsyncResult.success({
      guide: null,
      run: { _tag: "Failed", failedAt: "2026-10-01T00:00:00.000Z", detail: "old failure" },
    } as unknown as PullRequestReviewGuideResult),
  );
  // What the reviewGuide answer handler does before the Running answer replaces the atom's value.
  useGuideRunStore.getState().watch({
    environmentId,
    reference: reference(1),
    title: null,
    previousGuideAt: null,
    previousFailedAt: null,
    since: 0,
    answeredRunning: true,
  });
  expect(useGuideRunStore.getState().watches[key]).toBeDefined();
  registry.set(atom, AsyncResult.success(running));
  expect(useGuideRunStore.getState().watches[key]).toBeDefined();
  registry.set(atom, AsyncResult.success(idle));
  expect(useGuideRunStore.getState().watches[key]).toBe(undefined);
  stop();
});

it("lets a status read slower than the poll interval finish", async () => {
  using _timers = { [Symbol.dispose]: () => vi.useRealTimers() };
  vi.useFakeTimers();
  let reads = 0;
  let interrupted = 0;
  const replies: Array<(result: PullRequestReviewGuideResult) => void> = [];
  const slowAtom = Atom.make(
    Effect.gen(function* () {
      reads += 1;
      if (reads === 1) return running;
      return yield* Effect.promise(
        (signal) =>
          new Promise<PullRequestReviewGuideResult>((resolve) => {
            replies.push(resolve);
            signal.addEventListener("abort", () => {
              interrupted += 1;
            });
          }),
      );
    }),
  );
  const family = guides.family;
  guides.family = () => slowAtom;
  using _family = { [Symbol.dispose]: () => (guides.family = family) };
  vi.stubGlobal("document", { visibilityState: "hidden", hasFocus: () => false });
  using _document = { [Symbol.dispose]: () => vi.unstubAllGlobals() };
  const { stop, watch } = setup();
  const key = guideRunKey(environmentId, reference(1));
  watch(1);
  // The first poll starts a read that is still pending when the second poll fires.
  await vi.advanceTimersByTimeAsync(10_000);
  expect(interrupted).toBe(0);
  replies[0]?.({
    guide: null,
    run: { _tag: "Failed", failedAt: "2026-12-01T00:00:00.000Z", detail: "boom" },
  } as unknown as PullRequestReviewGuideResult);
  await vi.advanceTimersByTimeAsync(0);
  expect(useGuideRunStore.getState().watches[key]).toBe(undefined);
  stop();
});

it("holds back guide sounds, toasts, and system notifications when notificationEvents is needs-me", () => {
  const sent: Array<string> = [];
  class FakeNotification extends EventTarget {
    static permission = "granted";
    constructor(title: string) {
      super();
      sent.push(title);
    }
  }
  let focused = false;
  vi.stubGlobal("CSS", { escape: (value: string) => value });
  vi.stubGlobal("Notification", FakeNotification);
  vi.stubGlobal("document", {
    visibilityState: "visible",
    hasFocus: () => focused,
    querySelector: () => null,
  });
  using _globals = { [Symbol.dispose]: () => vi.unstubAllGlobals() };

  const { registry, stop, watch } = setup();
  guides.notificationEvents = "needs-me";

  const atom1 = guideAtom(`${environmentId}:1`);
  registry.set(atom1, AsyncResult.success(running));
  watch(1);
  registry.set(
    atom1,
    AsyncResult.success({
      guide: { generatedAt: "2026-12-01T00:00:00.000Z" },
      run: null,
    } as unknown as PullRequestReviewGuideResult),
  );
  expect(useGuideRunStore.getState().watches[guideRunKey(environmentId, reference(1))]).toBe(
    undefined,
  );

  focused = true;
  const atom2 = guideAtom(`${environmentId}:2`);
  registry.set(atom2, AsyncResult.success(running));
  watch(2);
  registry.set(
    atom2,
    AsyncResult.success({
      guide: null,
      run: { _tag: "Failed", failedAt: "2026-12-01T00:00:00.000Z", detail: "boom" },
    } as unknown as PullRequestReviewGuideResult),
  );
  expect(useGuideRunStore.getState().watches[guideRunKey(environmentId, reference(2))]).toBe(
    undefined,
  );

  expect(guides.sound).not.toHaveBeenCalled();
  expect(guides.toast).not.toHaveBeenCalled();
  expect(sent).toEqual([]);
  stop();
});
