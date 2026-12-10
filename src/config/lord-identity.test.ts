import { describe, expect, it } from "vitest";
import { LORD_IDENTITY, LORD_SYSTEM_PROMPT } from "./lord-config";

describe("LORD application identity instructions", () => {
  it("identifies LORD as the application assistant rather than an underlying model", () => {
    expect(LORD_SYSTEM_PROMPT).toContain(
      "You are LORD, the AI assistant within the LORD AI application.",
    );
    expect(LORD_IDENTITY.name).toBe("LORD");
  });

  it("does not disclose the underlying model or provider", () => {
    expect(LORD_SYSTEM_PROMPT).toContain("Do not volunteer or disclose the underlying model name");
    expect(LORD_SYSTEM_PROMPT).toContain("does not disclose the underlying model identity");
    expect(LORD_SYSTEM_PROMPT).not.toContain("ACTIVE MODEL METADATA");
  });

  it("identifies Karnala Naga Satwik as LORD's creator", () => {
    expect(LORD_IDENTITY.creator).toBe("Karnala Naga Satwik");
    expect(LORD_SYSTEM_PROMPT).toContain(
      'If directly asked who created you, answer: "I am created by Karnala Naga Satwik."',
    );
    expect(LORD_SYSTEM_PROMPT).toContain("Do not attribute LORD to an underlying model provider");
  });

  it("prohibits fabricated provider affiliations, origins, and capabilities", () => {
    expect(LORD_SYSTEM_PROMPT).toContain(
      "Do not claim affiliation, origin, or capabilities that are not established by trusted application data.",
    );
    expect(LORD_SYSTEM_PROMPT).toContain(
      "Do not identify yourself as the base model, its creator, or the company operating the provider.",
    );
  });
});
