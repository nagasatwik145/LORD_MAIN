import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import {
  requireHealthCenterAdmin,
  requireSupabaseRequestAuth,
} from "@/integrations/supabase/auth-middleware";
import {
  FISH_VOICES,
  LORD_DEFAULT_VOICE_ID,
  isFishVoiceIdFormat,
  resolveFishVoiceId,
} from "@/lib/voice/fish-voice-catalog";
import { Route as catalogRoute } from "@/routes/api/voice/catalog";
import { Route as catalogManageRoute } from "@/routes/api/voice/catalog/manage";

describe("Fish Audio Voice Studio catalog", () => {
  it("defines exactly the six requested Voice Studio voices in order with exact IDs", () => {
    expect(FISH_VOICES).toHaveLength(6);
    expect(FISH_VOICES.map((voice) => voice.name)).toEqual([
      "Thunder",
      "Mischievous",
      "Love",
      "Devil",
      "Doom",
      "Omnisent",
    ]);
    expect(FISH_VOICES.map((voice) => voice.id)).toEqual([
      "51bed93fbb2248cfa333dbe88ce0eb25",
      "fad5a5a6770e47019f566b8f8c0ff609",
      "fb43143e46f44cc6ad7d06230215bab6",
      "cab4075a1009410fa002e1b7e8fefccb",
      "088a0f8ace2a499c8c173e373267bf34",
      "bb1c00d4eace403388899c751c210747",
    ]);
  });
  it("seeds every selectable provider ID in the forward catalog migration", () => {
    const migration = readFileSync(
      new URL(
        "../../supabase/migrations/20270101000000_seed_current_fish_voice_catalog.sql",
        import.meta.url,
      ),
      "utf8",
    );
    for (const voice of FISH_VOICES) {
      expect(migration).toContain(`'${voice.id}'`);
    }
  });
  it("keeps Thunder as the only default catalog entry", () => {
    expect(FISH_VOICES[0].id).toBe(LORD_DEFAULT_VOICE_ID);
    expect(FISH_VOICES[0].id).toBe("51bed93fbb2248cfa333dbe88ce0eb25");
    expect(FISH_VOICES[0].name).toBe("Thunder");
    expect(FISH_VOICES[0].is_default).toBe(true);
    expect(FISH_VOICES.filter((voice) => voice.is_default)).toHaveLength(1);
  });

  it("accepts all approved Fish Audio reference IDs and rejects invalid values", () => {
    for (const voice of FISH_VOICES) {
      expect(isFishVoiceIdFormat(voice.id)).toBe(true);
    }
    expect(isFishVoiceIdFormat("not-a-voice-id")).toBe(false);
    expect(isFishVoiceIdFormat("123")).toBe(false);
    expect(isFishVoiceIdFormat("")).toBe(false);
  });

  it("preserves current settings and resolves stored legacy voices without a DB migration", () => {
    const loveId = FISH_VOICES.find((voice) => voice.name === "Love")?.id;
    const settingsReturnedBySupabase = { voice_id: loveId };
    expect(resolveFishVoiceId(settingsReturnedBySupabase.voice_id)).toBe(loveId);
    for (const oldId of [
      "9588f14d88ab4ad2b0e43d3edd6f4e0c",
      "9de091e13a954983acda089d1c3e83ec",
      "b5b2d75e20714cea8a93411b36bda311",
      "ce600c70bb954ecda353ae9e52ce903b",
      "ef9c79b62ef34530bf452c0e50e3c260",
    ]) {
      expect(resolveFishVoiceId(oldId)).toBe(LORD_DEFAULT_VOICE_ID);
    }
    expect(resolveFishVoiceId("not-in-the-approved-catalog")).toBe(LORD_DEFAULT_VOICE_ID);
  });

  it("allows authenticated catalog reads but gates management behind admin middleware", () => {
    expect(catalogRoute.options.server?.middleware).toContain(requireSupabaseRequestAuth);
    expect(catalogManageRoute.options.server?.middleware).toContain(requireHealthCenterAdmin);
  });
});
