ALTER TABLE public.user_settings
  ADD COLUMN IF NOT EXISTS voice_animations_enabled BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS voice_animation_intensity TEXT NOT NULL DEFAULT 'subtle';

ALTER TABLE public.user_settings
  DROP CONSTRAINT IF EXISTS user_settings_voice_animation_intensity_check,
  ADD CONSTRAINT user_settings_voice_animation_intensity_check
    CHECK (voice_animation_intensity IN ('off', 'subtle', 'balanced', 'dramatic'));

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime'
      AND schemaname = 'public'
      AND tablename = 'user_settings'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.user_settings;
  END IF;
END;
$$;
