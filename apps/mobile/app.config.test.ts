import { afterEach, expect, it, vi } from "vite-plus/test";

// Keep config parsing independent of local env files and build credentials.
vi.mock("../../scripts/lib/public-config.ts", () => ({
  loadRepoEnv: () => ({
    APP_VARIANT: process.env.APP_VARIANT,
    T3CODE_MOBILE_APP_ID: process.env.T3CODE_MOBILE_APP_ID,
  }),
}));

afterEach(() => {
  vi.unstubAllEnvs();
});

async function loadConfig(env: {
  readonly APP_VARIANT?: string | undefined;
  readonly T3CODE_MOBILE_APP_ID?: string | undefined;
}) {
  vi.resetModules();
  vi.stubEnv("APP_VARIANT", env.APP_VARIANT);
  vi.stubEnv("T3CODE_MOBILE_APP_ID", env.T3CODE_MOBILE_APP_ID);
  return (await import("./app.config.ts")).default;
}

it.each(["prod"])("rejects APP_VARIANT=%j before selecting production IDs", async (value) => {
  await expect(
    loadConfig({ APP_VARIANT: value, T3CODE_MOBILE_APP_ID: "com.example.t3code" }),
  ).rejects.toThrow("APP_VARIANT must be development, preview, or production.");
});

it("requires an explicit mobile app identifier instead of upstream defaults", async () => {
  await expect(loadConfig({})).rejects.toThrow(
    "Set T3CODE_MOBILE_APP_ID (or T3CODE_ANDROID_PACKAGE) to a reverse-DNS identifier such as com.example.t3code before building.",
  );
});

it.each([
  [undefined, "com.example.t3code"],
  ["production", "com.example.t3code"],
  ["preview", "com.example.t3code.preview"],
  ["development", "com.example.t3code.dev"],
])(
  "derives identifiers and disables upstream telemetry and updates for APP_VARIANT=%j",
  async (value, identifier) => {
    const config = await loadConfig({
      APP_VARIANT: value,
      T3CODE_MOBILE_APP_ID: "com.example.t3code",
    });
    expect(config.ios?.bundleIdentifier).toBe(identifier);
    expect(config.android?.package).toBe(identifier);
    expect(config.ios?.appleTeamId).toBeUndefined();
    expect(config.ios?.associatedDomains).toBeUndefined();
    expect(config.android?.intentFilters).toBeUndefined();
    expect(config.owner).toBeUndefined();
    expect(config.updates).toEqual({
      enabled: false,
      checkAutomatically: "NEVER",
      fallbackToCacheTimeout: 0,
    });
    expect(config.extra?.observability).toEqual({
      crashReportsEnabled: false,
      tracesUrl: null,
      tracesDataset: null,
      tracesToken: null,
    });
    expect(config.extra?.eas).toEqual({
      observe: { endpointUrl: "https://observe.invalid" },
    });
  },
);
