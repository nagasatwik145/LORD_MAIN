import { useQuery } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { useReducedMotion } from "framer-motion";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { getUserSettings } from "@/lib/user-settings.functions";
import {
  animationTheme,
  nextVoiceAnimationTrigger,
  shouldScheduleVoiceAnimation,
  startVoiceStormScheduler,
  voiceAnimationKind,
} from "@/lib/voice/storm-scheduler";
import { voiceThemeHasScheduledLightning, type LordVoiceTheme } from "@/lib/voice/voice-theme";

const ANIMATION_DURATION_MS = 960;

export function VoiceThemeAnimationProvider({
  children,
  settingsEnabled = true,
}: {
  children: ReactNode;
  settingsEnabled?: boolean;
}) {
  const reducedMotion = useReducedMotion();
  const fetchSettings = useServerFn(getUserSettings);
  const { data: accountSettings } = useQuery({
    queryKey: ["user_settings"],
    queryFn: () => fetchSettings(),
    enabled: settingsEnabled,
  });
  const activeTheme = animationTheme(accountSettings);
  const animationsEnabled = accountSettings?.voice_animations_enabled ?? true;
  const intensity = accountSettings?.voice_animation_intensity ?? "subtle";
  const accountDisplayTheme = accountSettings?.theme;
  const settingsReady = !settingsEnabled || accountSettings !== undefined;
  const canAnimate = settingsReady && animationsEnabled && intensity !== "off" && !reducedMotion;
  const scheduled = shouldScheduleVoiceAnimation(
    activeTheme,
    settingsReady && animationsEnabled,
    intensity,
    Boolean(reducedMotion),
  );

  const [trigger, setTrigger] = useState(0);
  const [overlayTheme, setOverlayTheme] = useState<LordVoiceTheme>("thunder");
  const [overlayVisible, setOverlayVisible] = useState(false);
  const [schedulerRunning, setSchedulerRunning] = useState(false);
  const [nextScheduledAt, setNextScheduledAt] = useState<number | null>(null);
  const [lastTriggerAt, setLastTriggerAt] = useState<number | null>(null);
  const [lastTriggerSource, setLastTriggerSource] = useState("none");
  const [diagnosticNow, setDiagnosticNow] = useState(Date.now());
  const [overlayStatus, setOverlayStatus] = useState("not rendered");
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const previousTheme = useRef<LordVoiceTheme | null>(null);
  const themeSwitchTimer = useRef<number | null>(null);

  const triggerAnimation = useCallback((theme: LordVoiceTheme, source: string) => {
    setOverlayTheme(theme);
    setTrigger((current) => nextVoiceAnimationTrigger(current));
    setOverlayVisible(true);
    setLastTriggerAt(Date.now());
    setLastTriggerSource(source);
  }, []);

  useEffect(() => {
    const root = document.documentElement;
    const priorTheme = previousTheme.current;
    previousTheme.current = activeTheme;

    root.dataset.voiceTheme = activeTheme;
    root.dataset.voiceAnimations =
      canAnimate && voiceThemeHasScheduledLightning(activeTheme) ? "on" : "off";
    root.dataset.voiceAnimationIntensity = intensity;
    root.dataset.voiceStorm = scheduled ? "on" : "off";
    root.dataset.voiceFog = canAnimate && activeTheme === "mischievous" ? "on" : "off";
    if (accountDisplayTheme) {
      const isLight = accountDisplayTheme === "light";
      root.classList.toggle("light", isLight);
      root.classList.toggle("dark", !isLight);
      try {
        window.localStorage.setItem("lord-theme", accountDisplayTheme);
      } catch {
        // The account setting still applies for this session.
      }
    }

    if (canAnimate && (priorTheme === null || priorTheme !== activeTheme)) {
      triggerAnimation(activeTheme, priorTheme === null ? "application start" : "theme change");
    }

    if (priorTheme !== null && priorTheme !== activeTheme && canAnimate) {
      root.dataset.voiceThemeSwitching = "true";
      if (themeSwitchTimer.current !== null) window.clearTimeout(themeSwitchTimer.current);
      themeSwitchTimer.current = window.setTimeout(() => {
        delete root.dataset.voiceThemeSwitching;
        themeSwitchTimer.current = null;
      }, 380);
    }
  }, [accountDisplayTheme, activeTheme, canAnimate, intensity, scheduled, triggerAnimation]);

  useEffect(
    () => () => {
      if (themeSwitchTimer.current !== null) window.clearTimeout(themeSwitchTimer.current);
    },
    [],
  );

  useEffect(() => {
    setSchedulerRunning(scheduled);
    setNextScheduledAt(scheduled ? Date.now() + 60_000 : null);
    if (!scheduled) return;

    const stop = startVoiceStormScheduler(() => {
      triggerAnimation(activeTheme, "scheduled");
      setNextScheduledAt(Date.now() + 60_000);
    });
    return () => {
      stop();
      setSchedulerRunning(false);
      setNextScheduledAt(null);
    };
  }, [activeTheme, scheduled, triggerAnimation]);

  useEffect(() => {
    if (!canAnimate) setOverlayVisible(false);
  }, [canAnimate]);

  useEffect(() => {
    if (!overlayVisible) return;
    const timer = window.setTimeout(() => setOverlayVisible(false), ANIMATION_DURATION_MS);
    return () => window.clearTimeout(timer);
  }, [trigger, overlayVisible]);

  useEffect(() => {
    if (!import.meta.env.DEV) return;
    const timer = window.setInterval(() => {
      setDiagnosticNow(Date.now());
      const overlay = overlayRef.current;
      let status = "not rendered";
      if (overlay) {
        const style = window.getComputedStyle(overlay);
        status =
          style.display === "none" || style.visibility === "hidden"
            ? "mounted · hidden"
            : `rendered · opacity ${Number(style.opacity).toFixed(2)}`;
      }
      setOverlayStatus((previous) => (previous === status ? previous : status));
    }, 100);
    return () => window.clearInterval(timer);
  }, []);

  const animationType = voiceAnimationKind(activeTheme);
  const diagnosticPanel = import.meta.env.DEV ? (
    <aside
      className="fixed bottom-3 right-3 z-[2147483001] max-w-xs rounded-lg border border-border bg-background/95 p-3 text-xs text-foreground shadow-xl"
      aria-label="Voice animation diagnostics"
      data-testid="voice-animation-diagnostics"
    >
      <p className="mb-1 font-semibold">Voice animation diagnostics</p>
      <p>Theme: {activeTheme}</p>
      <p>Animation: {animationType}</p>
      <p>
        Enabled: {String(animationsEnabled && intensity !== "off")} · Reduced motion:{" "}
        {String(Boolean(reducedMotion))}
      </p>
      <p>Scheduler: {schedulerRunning ? "running" : "stopped"}</p>
      <p>
        Next scheduled:{" "}
        {nextScheduledAt === null
          ? "—"
          : `${Math.max(0, Math.ceil((nextScheduledAt - diagnosticNow) / 1000))}s`}
      </p>
      <p>
        Last trigger:{" "}
        {lastTriggerAt === null
          ? "never"
          : `${lastTriggerSource} · ${new Date(lastTriggerAt).toLocaleTimeString()}`}
      </p>
      <p>Overlay: {overlayStatus}</p>
      <button
        type="button"
        onClick={() => triggerAnimation(activeTheme, "manual test")}
        disabled={!canAnimate}
        className="mt-2 rounded border border-primary/50 px-2 py-1 disabled:opacity-50"
      >
        Test Theme Animation
      </button>
    </aside>
  ) : null;

  return (
    <>
      {children}
      {typeof document !== "undefined" &&
        createPortal(
          <>
            {overlayVisible && (
              <div
                key={trigger}
                ref={overlayRef}
                aria-hidden="true"
                className={
                  overlayTheme === "mischievous"
                    ? "lord-voice-storm-overlay lord-voice-fog-test"
                    : "lord-voice-storm-overlay"
                }
                data-animation-theme={overlayTheme}
                data-animation-trigger={trigger}
              />
            )}
            {diagnosticPanel}
          </>,
          document.body,
        )}
    </>
  );
}
