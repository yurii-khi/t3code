import Constants from "expo-constants";

// Load expo-observe only when this build explicitly opted into crash reporting through a relay.
// Importing it otherwise installs its global JS error handler and requires the native module.
const relayUrl: unknown = Constants.expoConfig?.extra?.relay?.url;
const appVariant: unknown = Constants.expoConfig?.extra?.appVariant;
const buildCrashReportsEnabled: unknown =
  Constants.expoConfig?.extra?.observability?.crashReportsEnabled;

type ObserveApi = typeof import("expo-observe").Observe;

function loadObserve(): ObserveApi | null {
  if (!crashReportingAvailable) return null;
  try {
    return (require("expo-observe") as typeof import("expo-observe")).Observe;
  } catch (error: unknown) {
    console.warn("[observe] expo-observe is not linked in this build", error);
    return null;
  }
}

export const crashReportingAvailable =
  buildCrashReportsEnabled === true && typeof relayUrl === "string" && relayUrl.trim() !== "";

const observe = loadObserve();
let crashReportsActive = false;

export function reportObservedError(error: unknown): void {
  if (!observe || !crashReportsActive) return;
  observe.reportError(error);
}

interface PromiseRejectionTracker {
  readonly enablePromiseRejectionTracker?: (options: {
    readonly allRejections: boolean;
    readonly onUnhandled: (id: number, rejection: unknown) => void;
  }) => void;
}

// React Native tracks unhandled rejections only in development, for LogBox; Observe has no hook.
if (!__DEV__ && observe) {
  const hermes: PromiseRejectionTracker | undefined = Reflect.get(globalThis, "HermesInternal");
  hermes?.enablePromiseRejectionTracker?.({
    allRejections: true,
    onUnhandled: (_id, rejection) => reportObservedError(rejection),
  });
}

let latestConfiguration = 0;

// While sending is off, a dispatch pass drops what it finds, so one runs before turning it back on.
// Best effort: Observe skips the pass while it is backing off from a failed send.
export async function setCrashReportsEnabled(enabled: boolean) {
  const configuration = ++latestConfiguration;
  const dispatchingEnabled = observe !== null && enabled;
  crashReportsActive = dispatchingEnabled;
  if (!observe) return;
  if (dispatchingEnabled) {
    await observe.dispatchEvents();
    if (configuration !== latestConfiguration) return;
  }
  observe.configure({
    dispatchingEnabled,
    errorHandlingEnabled: dispatchingEnabled,
    networkTraces: false,
    ...(typeof appVariant === "string" ? { environment: appVariant } : {}),
  });
}

if (observe) {
  // Imported lazily so the persistence graph never runs ahead of the imports `index.ts` orders first.
  const changedSinceLoad = () => latestConfiguration !== 0;
  void import("../../persistence/imperative")
    .then(({ loadPreferences }) => loadPreferences())
    .then(
      (preferences) =>
        changedSinceLoad()
          ? undefined
          : setCrashReportsEnabled(preferences.crashReportsEnabled === true),
      (error: unknown) => {
        console.warn("[observe] could not read the crash report setting", error);
        return changedSinceLoad() ? undefined : setCrashReportsEnabled(false);
      },
    )
    .catch((error: unknown) => {
      console.warn("[observe] could not apply the crash report setting", error);
    });
}
