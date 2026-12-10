import { useState, useRef, useEffect, useCallback } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { Check, ChevronDown, Cpu, ImagePlus } from "lucide-react";
import { cn } from "@/lib/utils";
import { LORD_MODES, type LordMode } from "@/lib/modes";
import {
  OPENROUTER_CHAT_MODEL_OPTIONS,
  OPENROUTER_IMAGE_MODEL_OPTIONS,
  type OpenRouterSelectableChatModelId,
  type OpenRouterSelectableImageModelId,
} from "@/lib/ai/openrouter-models";

interface ModeSelectorProps {
  value: LordMode;
  onChange: (value: LordMode) => void;
}

export function ModeSelector({ value, onChange }: ModeSelectorProps) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  const handleSelect = useCallback(
    (mode: LordMode) => {
      onChange(mode);
      setOpen(false);
    },
    [onChange],
  );

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, []);

  const selected = LORD_MODES.find((m) => m.id === value) ?? LORD_MODES[1];
  const SelectedIcon = selected.icon;

  return (
    <div className="relative" ref={ref}>
      <motion.button
        type="button"
        onClick={() => setOpen(!open)}
        whileTap={{ scale: 0.96 }}
        className="flex items-center gap-1.5 rounded-full border border-white/10 bg-white/5 px-2.5 py-1.5 text-xs text-white/80 backdrop-blur transition hover:border-cyan-400/40 hover:text-cyan-200"
        aria-label="Select mode"
      >
        <SelectedIcon className="h-3.5 w-3.5 text-cyan-300" />
        <span className="font-medium">{selected.label}</span>
        <ChevronDown className={cn("h-3 w-3 transition-transform", open && "rotate-180")} />
      </motion.button>
      <AnimatePresence>
        {open && (
          <motion.div
            initial={{ opacity: 0, y: 8, scale: 0.96 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 8, scale: 0.96 }}
            transition={{ duration: 0.16, ease: "easeOut" }}
            className="absolute right-0 top-full z-50 mt-2 w-52 overflow-hidden rounded-2xl border border-white/10 bg-[rgba(18,20,28,0.92)] p-1 shadow-[0_20px_60px_rgba(0,0,0,0.6)] backdrop-blur-2xl"
          >
            {LORD_MODES.map((m) => {
              const active = m.id === value;
              const Icon = m.icon;
              return (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => handleSelect(m.id)}
                  className={cn(
                    "flex w-full items-center gap-2 rounded-xl px-3 py-2 text-left transition",
                    active
                      ? "bg-cyan-400/10 text-cyan-200"
                      : "text-white/70 hover:bg-white/5 hover:text-white",
                  )}
                >
                  <Icon className="h-4 w-4 text-cyan-300" />
                  <span className="flex flex-col">
                    <span className="text-sm font-medium">{m.label}</span>
                    <span className="text-[10px] text-white/40">{m.description}</span>
                  </span>
                  {active && <Check className="ml-auto h-4 w-4 text-cyan-300" />}
                </button>
              );
            })}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

export type ChatModelChoice =
  | "auto"
  | "qwen3-local"
  | OpenRouterSelectableChatModelId
  | OpenRouterSelectableImageModelId;

interface ModelSelectorProps {
  value: ChatModelChoice;
  onChange: (value: ChatModelChoice) => void;
}

export function ModelSelector({ value, onChange }: ModelSelectorProps) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const selectedLabel =
    value === "auto"
      ? "Auto"
      : value === "qwen3-local"
        ? "Qwen3 local"
        : (OPENROUTER_CHAT_MODEL_OPTIONS.find((option) => option.id === value)?.label ??
          OPENROUTER_IMAGE_MODEL_OPTIONS.find((option) => option.id === value)?.label ??
          "Auto");

  useEffect(() => {
    const onDown = (event: MouseEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, []);

  return (
    <div className="relative" ref={ref}>
      <button
        type="button"
        onClick={() => setOpen((current) => !current)}
        aria-label="Select AI model"
        aria-expanded={open}
        className="inline-flex h-9 items-center gap-1.5 rounded-full border border-cyan-400/20 bg-cyan-400/5 px-2.5 text-xs font-semibold text-cyan-100"
      >
        <Cpu className="h-3.5 w-3.5" />
        {selectedLabel}
        <ChevronDown className={cn("h-3 w-3 transition-transform", open && "rotate-180")} />
      </button>
      <AnimatePresence>
        {open && (
          <motion.div
            initial={{ opacity: 0, y: 8, scale: 0.96 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 8, scale: 0.96 }}
            transition={{ duration: 0.16, ease: "easeOut" }}
            role="menu"
            className="absolute right-0 top-full z-50 mt-2 max-h-[min(75vh,34rem)] w-72 overflow-y-auto rounded-2xl border border-white/10 bg-[rgba(18,20,28,0.97)] p-2.5 shadow-[0_20px_60px_rgba(0,0,0,0.6)] backdrop-blur-2xl"
          >
            <div className="border-b border-white/10 px-2 pb-2 text-xs font-semibold text-white">
              AI Model
            </div>
            {(
              [
                {
                  id: "auto",
                  label: "Auto",
                  description: "Automatically choose an available provider and model.",
                },
                {
                  id: "qwen3-local",
                  label: "Qwen3 local",
                  description: "Use the local Qwen3 server at 127.0.0.1:8080.",
                },
              ] as const
            ).map((option) => {
              const active = option.id === value;
              return (
                <button
                  key={option.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={active}
                  onClick={() => {
                    onChange(option.id);
                    setOpen(false);
                  }}
                  className={cn(
                    "mt-1.5 flex w-full items-start gap-2 rounded-xl border px-3 py-2.5 text-left",
                    active
                      ? "border-cyan-400/30 bg-cyan-400/10 text-cyan-100"
                      : "border-transparent text-white/80 hover:bg-white/5 hover:text-white",
                  )}
                >
                  <Cpu className="mt-0.5 h-4 w-4 shrink-0 text-cyan-300" />
                  <span className="min-w-0 flex-1">
                    <span className="block text-xs font-semibold">{option.label}</span>
                    <span className="mt-1 block text-[10px] text-white/50">
                      {option.description}
                    </span>
                  </span>
                  {active && <Check className="mt-0.5 h-4 w-4 shrink-0 text-cyan-300" />}
                </button>
              );
            })}
            <div className="mt-2 border-t border-white/10 pt-2">
              <div className="px-2 pb-1 text-[10px] font-semibold uppercase tracking-wide text-white/40">
                OpenRouter
              </div>
              {OPENROUTER_CHAT_MODEL_OPTIONS.map((option) => {
                const active = option.id === value;
                return (
                  <button
                    key={option.id}
                    type="button"
                    role="menuitemradio"
                    aria-checked={active}
                    onClick={() => {
                      onChange(option.id);
                      setOpen(false);
                    }}
                    className={cn(
                      "mt-1.5 flex w-full items-start gap-2 rounded-xl border px-3 py-2.5 text-left",
                      active
                        ? "border-cyan-400/30 bg-cyan-400/10 text-cyan-100"
                        : "border-transparent text-white/80 hover:bg-white/5 hover:text-white",
                    )}
                  >
                    <Cpu className="mt-0.5 h-4 w-4 shrink-0 text-cyan-300" />
                    <span className="min-w-0 flex-1">
                      <span className="block text-xs font-semibold">
                        {option.label}
                        {option.access === "pro" ? " · Pro" : ""}
                      </span>
                      <span className="mt-1 block text-[10px] text-white/50">
                        {option.description}
                      </span>
                    </span>
                    {active && <Check className="mt-0.5 h-4 w-4 shrink-0 text-cyan-300" />}
                  </button>
                );
              })}
              <div className="px-2 pb-1 pt-3 text-[10px] font-semibold uppercase tracking-wide text-white/40">
                Image generation
              </div>
              {OPENROUTER_IMAGE_MODEL_OPTIONS.map((option) => {
                const active = option.id === value;
                return (
                  <button
                    key={option.id}
                    type="button"
                    role="menuitemradio"
                    aria-checked={active}
                    onClick={() => {
                      onChange(option.id);
                      setOpen(false);
                    }}
                    className={cn(
                      "mt-1.5 flex w-full items-start gap-2 rounded-xl border px-3 py-2.5 text-left",
                      active
                        ? "border-cyan-400/30 bg-cyan-400/10 text-cyan-100"
                        : "border-transparent text-white/80 hover:bg-white/5 hover:text-white",
                    )}
                  >
                    <ImagePlus className="mt-0.5 h-4 w-4 shrink-0 text-cyan-300" />
                    <span className="min-w-0 flex-1">
                      <span className="block text-xs font-semibold">
                        {option.label} · Pro
                      </span>
                      <span className="mt-1 block text-[10px] text-white/50">
                        {option.description}
                      </span>
                    </span>
                    {active && <Check className="mt-0.5 h-4 w-4 shrink-0 text-cyan-300" />}
                  </button>
                );
              })}
              {[
                {
                  id: "google/gemini-3.8-flash:batch",
                  label: "Gemini 3.8 Flash (Batch)",
                  description: "Batch-only endpoint; it cannot serve interactive chat.",
                },
              ].map((option) => (
                <div
                  key={option.id}
                  aria-disabled="true"
                  className="mt-1.5 flex w-full items-start gap-2 rounded-xl border border-transparent px-3 py-2.5 text-left text-white/35"
                >
                  <Cpu className="mt-0.5 h-4 w-4 shrink-0" />
                  <span className="min-w-0 flex-1">
                    <span className="block text-xs font-semibold">{option.label}</span>
                    <span className="mt-1 block text-[10px] text-white/35">
                      {option.description}
                    </span>
                  </span>
                </div>
              ))}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
