-- Keep the selectable Voice Studio IDs present in the catalog referenced by
-- user_settings.voice_id. These are the supported Fish Audio provider IDs
-- from src/lib/voice/fish-voice-catalog.ts.
--
-- Existing user_settings.voice_id values and legacy catalog rows are left
-- unchanged so saved preferences continue to satisfy the foreign key.

-- Clear the previous catalog default before promoting Thunder, preserving the
-- partial unique index that allows only one default catalog entry.
UPDATE public.fish_voice_catalog
SET is_default = false
WHERE is_default = true
  AND id <> '51bed93fbb2248cfa333dbe88ce0eb25';

INSERT INTO public.fish_voice_catalog (id, name, description, category, is_default)
VALUES
  ('51bed93fbb2248cfa333dbe88ce0eb25', 'Thunder', 'A powerful assistant voice.', 'assistant', true),
  ('fad5a5a6770e47019f566b8f8c0ff609', 'Mischievous', 'A playful assistant voice.', 'assistant', false),
  ('fb43143e46f44cc6ad7d06230215bab6', 'Love', 'A warm assistant voice.', 'assistant', false),
  ('cab4075a1009410fa002e1b7e8fefccb', 'Devil', 'A dramatic assistant voice.', 'assistant', false),
  ('088a0f8ace2a499c8c173e373267bf34', 'Doom', 'A deep assistant voice.', 'assistant', false),
  ('bb1c00d4eace403388899c751c210747', 'Omnisent', 'An expressive assistant voice.', 'assistant', false)
ON CONFLICT (id) DO UPDATE
SET
  name = EXCLUDED.name,
  description = EXCLUDED.description,
  category = EXCLUDED.category,
  is_default = EXCLUDED.is_default;

qq