/** Public Fish Audio reference IDs; API credentials remain server-only. */
export type FishVoiceCategory = "assistant" | "feminine" | "masculine" | "character" | "other";

export interface FishVoice {
  id: string;
  name: string;
  description: string;
  category: FishVoiceCategory;
  is_default?: boolean;
}

/** The current Voice Studio collection, in the requested display order. */
export const FISH_VOICES = [
  {
    id: "51bed93fbb2248cfa333dbe88ce0eb25",
    name: "Thunder",
    description: "A powerful assistant voice.",
    category: "assistant",
    is_default: true,
  },
  {
    id: "fad5a5a6770e47019f566b8f8c0ff609",
    name: "Mischievous",
    description: "A playful assistant voice.",
    category: "assistant",
    is_default: false,
  },
  {
    id: "fb43143e46f44cc6ad7d06230215bab6",
    name: "Love",
    description: "A warm assistant voice.",
    category: "assistant",
    is_default: false,
  },
  {
    id: "cab4075a1009410fa002e1b7e8fefccb",
    name: "Devil",
    description: "A dramatic assistant voice.",
    category: "assistant",
    is_default: false,
  },
  {
    id: "088a0f8ace2a499c8c173e373267bf34",
    name: "Doom",
    description: "A deep assistant voice.",
    category: "assistant",
    is_default: false,
  },
  {
    id: "bb1c00d4eace403388899c751c210747",
    name: "Omnisent",
    description: "An expressive assistant voice.",
    category: "assistant",
    is_default: false,
  },
] as const;

export const LORD_DEFAULT_VOICE_ID = FISH_VOICES[0].id;

// Existing account settings keep their stored values. At read time, old
// built-in IDs resolve to the new default; no database migration is needed.
const LEGACY_VOICE_ID_ALIASES = new Set([
  "9588f14d88ab4ad2b0e43d3edd6f4e0c", // Lord
  "9de091e13a954983acda089d1c3e83ec", // Lord-Tutor
  "b5b2d75e20714cea8a93411b36bda311", // Potato
  "ce600c70bb954ecda353ae9e52ce903b", // Victor
  "ef9c79b62ef34530bf452c0e50e3c260", // Previously mislabeled as Victor
]);

export function resolveFishVoiceId(value: unknown): string {
  if (typeof value !== "string") return LORD_DEFAULT_VOICE_ID;
  if (LEGACY_VOICE_ID_ALIASES.has(value)) return LORD_DEFAULT_VOICE_ID;
  return FISH_VOICES.some((voice) => voice.id === value) ? value : LORD_DEFAULT_VOICE_ID;
}

export function isFishVoiceIdFormat(value: unknown): value is string {
  return typeof value === "string" && /^[a-f\d]{32}$/i.test(value);
}
