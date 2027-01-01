import { describe, expect, it } from "vitest";
import { APP_NAVIGATION, ANDROID_NAVIGATION } from "./app-navigation";

describe("app navigation", () => {
  it("uses unique destinations and sends Tasks to the unified task center", () => {
    const destinations = APP_NAVIGATION.map(({ to }) => to);
    expect(new Set(destinations).size).toBe(destinations.length);
    expect(APP_NAVIGATION.find(({ label }) => label === "Tasks & Notifications")?.to).toBe(
      "/tasks",
    );
    expect(APP_NAVIGATION.find(({ label }) => label === "Health Center")?.to).toBe(
      "/observability",
    );
    expect(APP_NAVIGATION.find(({ label }) => label === "Home")?.to).toBe("/chat");
    expect(APP_NAVIGATION.find(({ label }) => label === "Dashboard")?.to).toBe("/dashboard");
  });

  it("contains exactly the seven approved sections for Android navigation", () => {
    const androidDestinations = ANDROID_NAVIGATION.map(({ to }) => to);
    expect(androidDestinations).toEqual([
      "/chat",
      "/dashboard",
      "/memory",
      "/command-center",
      "/study",
      "/calendar",
      "/tasks",
    ]);
  });
});
