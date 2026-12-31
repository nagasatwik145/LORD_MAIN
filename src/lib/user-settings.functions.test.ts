import { describe, expect, it, vi } from "vitest";

const serverFnHandlers = vi.hoisted(() => ({ handlers: [] as Array<(input: never) => unknown> }));

vi.mock("@tanstack/react-start", () => ({
  createServerFn: () => {
    const builder = {
      middleware: () => builder,
      validator: () => builder,
      handler: (handler: (input: never) => unknown) => {
        serverFnHandlers.handlers.push(handler);
        return handler;
      },
    };
    return builder;
  },
}));

vi.mock("@/integrations/supabase/auth-middleware", () => ({ requireSupabaseAuth: vi.fn() }));
vi.mock("@/lib/voice/fish-voice-catalog.server", () => ({
  isTrustedFishVoiceId: vi.fn(async () => true),
}));

import { FISH_VOICES } from "@/lib/voice/fish-voice-catalog";
import "./user-settings.functions";

describe("updateUserSettings voice persistence", () => {
  it("upserts each exact catalog voice ID into the authenticated user's settings", async () => {
    const upsert = vi.fn().mockResolvedValue({ error: null });
    const from = vi.fn(() => ({ upsert }));
    const updateHandler = serverFnHandlers.handlers[1] as (input: {
      data: { voice_id: string };
      context: { supabase: { from: typeof from }; userId: string };
    }) => Promise<unknown>;

    for (const voice of FISH_VOICES) {
      await updateHandler({
        data: { voice_id: voice.id },
        context: { supabase: { from }, userId: "test-user" },
      });
      expect(upsert).toHaveBeenLastCalledWith(
        expect.objectContaining({ user_id: "test-user", voice_id: voice.id }),
        { onConflict: "user_id" },
      );
    }

    expect(upsert).toHaveBeenCalledTimes(FISH_VOICES.length);
  });
});
