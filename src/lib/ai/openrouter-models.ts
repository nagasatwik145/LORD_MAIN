export const OPENROUTER_CHAT_MODEL_OPTIONS = [
  {
    id: "meta/muse-ember-1.1:free",
    label: "Muse Ember 1.1",
    description: "Free OpenRouter chat model.",
    access: "free",
    supportsVision: true,
    maxContextTokens: 1_048_576,
  },
  {
    id: "google/gemini-3.8-flash",
    label: "Gemini 3.8 Flash",
    description: "Interactive chat endpoint. The batch endpoint is not supported in chat.",
    access: "pro",
    supportsVision: false,
    maxContextTokens: 8_192,
  },
  {
    id: "openai/gpt-6.2-astra-pro",
    label: "GPT-6.2 Astra Pro",
    description: "OpenRouter chat model. LORD Pro required.",
    access: "pro",
    supportsVision: false,
    maxContextTokens: 8_192,
  },
] as const;

export type OpenRouterSelectableChatModelId = (typeof OPENROUTER_CHAT_MODEL_OPTIONS)[number]["id"];

export const OPENROUTER_IMAGE_MODEL_OPTIONS = [
  {
    id: "google/gemini-nano-banana-3",
    label: "Nano Banana 3",
    description: "Generate images and edit them using reference images.",
    access: "pro",
    maxImagesPerRequest: 1,
    maxReferenceImages: 14,
    supportsResolution: true,
  },
] as const;

export type OpenRouterSelectableImageModelId =
  (typeof OPENROUTER_IMAGE_MODEL_OPTIONS)[number]["id"];

export const DEFAULT_OPENROUTER_IMAGE_MODEL_ID: OpenRouterSelectableImageModelId =
  "google/gemini-nano-banana-3";

export function isSelectableImageModelId(value: string): value is OpenRouterSelectableImageModelId {
  return OPENROUTER_IMAGE_MODEL_OPTIONS.some((model) => model.id === value);
}
