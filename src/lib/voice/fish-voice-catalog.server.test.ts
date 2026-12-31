import { describe, expect, it, vi } from "vitest";
import { FISH_VOICES } from "./fish-voice-catalog";

vi.mock("@/integrations/supabase/client.server", () => ({
  supabaseAdmin: { from: vi.fn() },
}));

import { isTrustedFishVoiceId } from "./fish-voice-catalog.server";

describe("server Fish voice allowlist", () => {
  it("accepts approved catalog voices even when no optional database row exists", async () => {
    for (const voice of FISH_VOICES) {
      await expect(isTrustedFishVoiceId(voice.id)).resolves.toBe(true);
    }
  });

  it("rejects IDs outside the approved catalog", async () => {
    await expect(isTrustedFishVoiceId("ffffffffffffffffffffffffffffffff")).resolves.toBe(false);
  });
});
