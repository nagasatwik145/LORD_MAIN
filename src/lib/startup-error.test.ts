import { describe, expect, it } from "vitest";
import { getStartupErrorDetails } from "./startup-error";

describe("startup error presentation", () => {
  it("does not report a JavaScript TypeError as a server connection failure", () => {
    const details = getStartupErrorDetails(
      new TypeError("Cannot read properties of undefined (reading 'map')"),
    );

    expect(details.diagnosticCode).toBe("STARTUP-TYPEERROR");
    expect(details.failureType).toBe("javascript_typeerror");
    expect(details.userMessage).toContain("client-side JavaScript error");
    expect(details.userMessage).not.toContain("connect to its server");
    expect(details.stack).toContain("TypeError");
  });

  it("keeps recognized network errors labeled as connectivity failures", () => {
    const details = getStartupErrorDetails(new Error("Network request failed"));

    expect(details.failureType).toBe("network");
    expect(details.userMessage).toContain("connect to its server");
  });
});
