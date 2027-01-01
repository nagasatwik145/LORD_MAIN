import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";

describe("service worker request caching", () => {
  it("always lets TanStack server-function requests reach the network", () => {
    const source = readFileSync(new URL("../../public/sw.js", import.meta.url), "utf8");
    const listeners = new Map<string, (event: unknown) => void>();
    const self = {
      location: { origin: "https://lord.example" },
      addEventListener: (type: string, listener: (event: unknown) => void) => {
        listeners.set(type, listener);
      },
      skipWaiting: vi.fn(),
      clients: { claim: vi.fn() },
    };
    runInNewContext(source, { self, caches: {}, URL });

    const respondWith = vi.fn();
    listeners.get("fetch")?.({
      request: {
        method: "GET",
        mode: "cors",
        url: "https://lord.example/_serverFn/get-user-settings",
      },
      respondWith,
    });

    expect(respondWith).not.toHaveBeenCalled();
  });
});
