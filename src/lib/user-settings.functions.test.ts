import { describe, expect, it, vi } from "vitest";

const serverFnHandlers = vi.hoisted(() => ({ handlers: [] as Array<(input: never) => unknown> }));
const responseHeaders = vi.hoisted(() => ({ set: vi.fn() }));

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
vi.mock("@tanstack/react-start/server", () => ({
  setResponseHeader: responseHeaders.set,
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
      await expect(
        updateHandler({
          data: { voice_id: voice.id },
          context: { supabase: { from }, userId: "test-user" },
        }),
      ).resolves.toEqual({ ok: true });
      expect(upsert).toHaveBeenLastCalledWith(
        expect.objectContaining({ user_id: "test-user", voice_id: voice.id }),
        { onConflict: "user_id" },
      );
    }

    expect(upsert).toHaveBeenCalledTimes(FISH_VOICES.length);
  });

  it("surfaces a failed Supabase upsert instead of reporting a successful save", async () => {
    const databaseError = new Error("write rejected");
    const upsert = vi.fn().mockResolvedValue({ error: databaseError });
    const from = vi.fn(() => ({ upsert }));
    const updateHandler = serverFnHandlers.handlers[1] as (input: {
      data: { voice_id: string };
      context: { supabase: { from: typeof from }; userId: string };
    }) => Promise<unknown>;

    await expect(
      updateHandler({
        data: { voice_id: FISH_VOICES[1].id },
        context: { supabase: { from }, userId: "test-user" },
      }),
    ).rejects.toBe(databaseError);
  });

  it("loads the saved voice for the authenticated user with private no-store response headers", async () => {
    const voice = FISH_VOICES[1];
    const maybeSingle = vi.fn().mockResolvedValue({
      data: { voice_id: voice.id, auto_speak: true },
      error: null,
    });
    const eq = vi.fn(() => ({ maybeSingle }));
    const select = vi.fn(() => ({ eq }));
    const from = vi.fn(() => ({ select }));
    const getHandler = serverFnHandlers.handlers[0] as (input: {
      context: { supabase: { from: typeof from }; userId: string };
    }) => Promise<unknown>;

    await expect(
      getHandler({ context: { supabase: { from }, userId: "test-user" } }),
    ).resolves.toEqual({ voice_id: voice.id, auto_speak: true });
    expect(eq).toHaveBeenCalledWith("user_id", "test-user");
    expect(responseHeaders.set).toHaveBeenCalledWith("Cache-Control", "private, no-store");
  });
});
