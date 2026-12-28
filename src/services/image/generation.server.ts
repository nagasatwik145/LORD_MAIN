import "@tanstack/react-start/server-only";
import {
  OPENROUTER_IMAGE_MODEL_OPTIONS,
  type OpenRouterSelectableImageModelId,
} from "@/lib/ai/openrouter-models";

const OPENROUTER_IMAGES_URL = "https://openrouter.ai/api/v1/images";
const IMAGE_OUTPUT_LIMIT_BYTES = 10 * 1024 * 1024;
const IMAGE_GENERATION_WINDOW_MS = 60_000;
const IMAGE_GENERATION_MAX_PER_USER = 8;
const imageGenerationRequests = new Map<string, number[]>();

export class ImageGenerationError extends Error {
  constructor(
    message: string,
    readonly status = 502,
  ) {
    super(message);
    this.name = "ImageGenerationError";
  }
}

export interface ImageGenerationReference {
  mediaType: string;
  dataUrl: string;
}

export interface GeneratedImageAsset {
  bytes: Uint8Array;
  mimeType: "image/png" | "image/jpeg" | "image/webp" | "image/gif";
  width: number;
  height: number;
  costUsd: number | null;
}

export interface OpenRouterImageGenerationResult {
  images: GeneratedImageAsset[];
  message?: string;
}

interface ProviderImage {
  url?: unknown;
  b64_json?: unknown;
  media_type?: unknown;
}

interface ProviderResponse {
  data?: unknown;
  usage?: { cost?: unknown };
  error?: { message?: unknown };
}

export function claimImageGenerationQuota(
  userId: string,
  count: number,
  now = Date.now(),
): boolean {
  const recent = (imageGenerationRequests.get(userId) ?? []).filter(
    (timestamp) => now - timestamp < IMAGE_GENERATION_WINDOW_MS,
  );
  if (recent.length + count > IMAGE_GENERATION_MAX_PER_USER) {
    imageGenerationRequests.set(userId, recent);
    return false;
  }
  for (let index = 0; index < count; index += 1) recent.push(now);
  imageGenerationRequests.set(userId, recent);
  if (imageGenerationRequests.size > 5_000) {
    for (const [id, timestamps] of imageGenerationRequests) {
      if (timestamps.every((timestamp) => now - timestamp >= IMAGE_GENERATION_WINDOW_MS)) {
        imageGenerationRequests.delete(id);
      }
    }
  }
  return true;
}

export async function generateOpenRouterImages(options: {
  apiKey: string;
  modelId: OpenRouterSelectableImageModelId;
  prompt: string;
  count: number;
  aspectRatio: string;
  references: readonly ImageGenerationReference[];
  signal?: AbortSignal;
  fetcher?: typeof fetch;
  onImage?: (image: GeneratedImageAsset, completed: number, total: number) => Promise<void> | void;
}): Promise<OpenRouterImageGenerationResult> {
  const model = OPENROUTER_IMAGE_MODEL_OPTIONS.find((option) => option.id === options.modelId);
  if (!model) throw new ImageGenerationError("The selected image model is not supported.", 400);
  if (options.count < 1 || options.count > 4 || options.count > model.maxImagesPerRequest * 4) {
    throw new ImageGenerationError("Request between one and four images at a time.", 400);
  }
  if (options.references.length > model.maxReferenceImages) {
    throw new ImageGenerationError("Too many reference images for this model.", 400);
  }

  const fetcher = options.fetcher ?? fetch;
  const signal = combineTimeoutSignal(options.signal);
  const images: GeneratedImageAsset[] = [];
  const errors: string[] = [];
  let firstErrorStatus = 502;
  const requestCount = options.count;

  for (let requestIndex = 0; requestIndex < requestCount; requestIndex += 1) {
    try {
      const requestResult = await requestOpenRouterImage({
        apiKey: options.apiKey,
        modelId: options.modelId,
        prompt: options.prompt,
        count: 1,
        aspectRatio: options.aspectRatio,
        references: options.references,
        supportsResolution: model.supportsResolution,
        signal,
        fetcher,
      });
      for (const image of requestResult.images) {
        await options.onImage?.(image, images.length + 1, options.count);
        images.push(image);
      }
    } catch (error) {
      if (errors.length === 0 && error instanceof ImageGenerationError) {
        firstErrorStatus = error.status;
      }
      errors.push(
        error instanceof ImageGenerationError
          ? error.message
          : "OpenRouter image generation is temporarily unavailable.",
      );
      break;
    }
  }

  if (images.length === 0) {
    throw new ImageGenerationError(
      errors[0] ?? "OpenRouter did not return an image.",
      firstErrorStatus,
    );
  }
  if (images.length < options.count) {
    return {
      images,
      message: `Generated ${images.length} of ${options.count} requested images. ${errors[0] ?? "Some images could not be completed."}`,
    };
  }
  return { images };
}

async function requestOpenRouterImage(options: {
  apiKey: string;
  modelId: OpenRouterSelectableImageModelId;
  prompt: string;
  count: number;
  aspectRatio: string;
  references: readonly ImageGenerationReference[];
  supportsResolution: boolean;
  signal: AbortSignal;
  fetcher: typeof fetch;
}): Promise<{ images: GeneratedImageAsset[] }> {
  const body: Record<string, unknown> = {
    model: options.modelId,
    prompt: options.prompt,
    response_format: "url",
    n: options.count,
    aspect_ratio: options.aspectRatio,
    ...(options.supportsResolution
      ? { resolution: "1K" }
      : { quality: "medium", output_format: "png" }),
    ...(options.references.length
      ? {
          input_references: options.references.map((reference) => ({
            type: "image_url",
            image_url: { url: reference.dataUrl },
          })),
        }
      : {}),
  };

  let response: Response;
  try {
    response = await options.fetcher(OPENROUTER_IMAGES_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${options.apiKey}`,
        "Content-Type": "application/json",
        "HTTP-Referer": "https://lordai.app",
        "X-Title": "LordAI",
      },
      body: JSON.stringify(body),
      signal: options.signal,
    });
  } catch {
    throw new ImageGenerationError("Could not reach OpenRouter. Please retry.", 503);
  }

  const payload = (await response.json().catch(() => null)) as ProviderResponse | null;
  if (!response.ok) {
    throw new ImageGenerationError(providerErrorMessage(response.status, payload), response.status);
  }
  if (!payload || !Array.isArray(payload.data)) {
    throw new ImageGenerationError("OpenRouter returned an invalid image response.");
  }
  const returnedImages = payload.data as ProviderImage[];
  if (returnedImages.length === 0 || returnedImages.length > options.count) {
    throw new ImageGenerationError("OpenRouter returned an unexpected number of images.");
  }

  const totalCost = positiveNumber(payload.usage?.cost);
  const images: GeneratedImageAsset[] = [];
  for (const item of returnedImages) {
    const bytesAndMime = await downloadProviderImage(item, options.signal, options.fetcher);
    const dimensions = readImageDimensions(bytesAndMime.bytes, bytesAndMime.mimeType);
    if (
      !dimensions ||
      dimensions.width < 256 ||
      dimensions.height < 256 ||
      dimensions.width > 4096 ||
      dimensions.height > 4096
    ) {
      throw new ImageGenerationError("The provider returned an unsupported image size.");
    }
    images.push({
      ...bytesAndMime,
      ...dimensions,
      costUsd: totalCost === null ? null : totalCost / returnedImages.length,
    });
  }
  return { images };
}

async function downloadProviderImage(
  image: ProviderImage,
  signal: AbortSignal,
  fetcher: typeof fetch,
): Promise<Pick<GeneratedImageAsset, "bytes" | "mimeType">> {
  let bytes: Uint8Array;
  let declaredMimeType: string | null =
    typeof image.media_type === "string" ? image.media_type : null;

  if (typeof image.b64_json === "string") {
    if (image.b64_json.length > Math.ceil((IMAGE_OUTPUT_LIMIT_BYTES * 4) / 3) + 4) {
      throw new ImageGenerationError("The generated image exceeds the 10 MB storage limit.");
    }
    bytes = new Uint8Array(Buffer.from(image.b64_json, "base64"));
  } else if (typeof image.url === "string") {
    let url: URL;
    try {
      url = new URL(image.url);
    } catch {
      throw new ImageGenerationError("OpenRouter returned an invalid image URL.");
    }
    if (url.protocol !== "https:" || url.hostname !== "storage.googleapis.com") {
      throw new ImageGenerationError("OpenRouter returned an untrusted image URL.");
    }
    let response: Response;
    try {
      response = await fetcher(url, { signal });
    } catch {
      throw new ImageGenerationError("Could not retrieve the generated image.");
    }
    if (!response.ok || !response.body) {
      throw new ImageGenerationError("Could not retrieve the generated image.");
    }
    declaredMimeType = response.headers.get("content-type")?.split(";")[0] ?? declaredMimeType;
    bytes = await readLimitedResponse(response);
  } else {
    throw new ImageGenerationError("OpenRouter returned no image data.");
  }

  if (bytes.byteLength === 0 || bytes.byteLength > IMAGE_OUTPUT_LIMIT_BYTES) {
    throw new ImageGenerationError("The generated image exceeds the 10 MB storage limit.");
  }
  const mimeType = detectImageMimeType(bytes);
  if (!mimeType || (declaredMimeType && declaredMimeType !== mimeType)) {
    throw new ImageGenerationError("The provider returned an unsupported image format.");
  }
  return { bytes, mimeType };
}

async function readLimitedResponse(response: Response): Promise<Uint8Array> {
  const length = Number(response.headers.get("content-length"));
  if (Number.isFinite(length) && length > IMAGE_OUTPUT_LIMIT_BYTES) {
    await response.body?.cancel();
    throw new ImageGenerationError("The generated image exceeds the 10 MB storage limit.");
  }
  if (!response.body) throw new ImageGenerationError("Could not retrieve the generated image.");

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > IMAGE_OUTPUT_LIMIT_BYTES) {
        await reader.cancel();
        throw new ImageGenerationError("The generated image exceeds the 10 MB storage limit.");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const output = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

function detectImageMimeType(bytes: Uint8Array): GeneratedImageAsset["mimeType"] | null {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (bytes.length >= 12 && ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "WEBP") {
    return "image/webp";
  }
  if (bytes.length >= 6 && ["GIF87a", "GIF89a"].includes(ascii(bytes, 0, 6))) {
    return "image/gif";
  }
  return null;
}

function readImageDimensions(
  bytes: Uint8Array,
  mimeType: GeneratedImageAsset["mimeType"],
): { width: number; height: number } | null {
  if (mimeType === "image/png" && bytes.length >= 24) {
    return { width: readUint32(bytes, 16), height: readUint32(bytes, 20) };
  }
  if (mimeType === "image/gif" && bytes.length >= 10) {
    return { width: bytes[6] | (bytes[7] << 8), height: bytes[8] | (bytes[9] << 8) };
  }
  if (mimeType === "image/webp" && bytes.length >= 30 && ascii(bytes, 12, 4) === "VP8X") {
    return {
      width: 1 + bytes[24] + (bytes[25] << 8) + (bytes[26] << 16),
      height: 1 + bytes[27] + (bytes[28] << 8) + (bytes[29] << 16),
    };
  }
  if (mimeType === "image/jpeg") return readJpegDimensions(bytes);
  return null;
}

function readJpegDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  const startOfFrameMarkers = new Set([
    0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
  ]);
  let offset = 2;
  while (offset + 8 < bytes.length) {
    if (bytes[offset] !== 0xff) return null;
    const marker = bytes[offset + 1];
    const segmentLength = (bytes[offset + 2] << 8) | bytes[offset + 3];
    if (startOfFrameMarkers.has(marker)) {
      return {
        height: (bytes[offset + 5] << 8) | bytes[offset + 6],
        width: (bytes[offset + 7] << 8) | bytes[offset + 8],
      };
    }
    if (segmentLength < 2) return null;
    offset += segmentLength + 2;
  }
  return null;
}

function readUint32(bytes: Uint8Array, offset: number): number {
  return (
    bytes[offset] * 0x1000000 +
    (bytes[offset + 1] << 16) +
    (bytes[offset + 2] << 8) +
    bytes[offset + 3]
  );
}

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  return String.fromCharCode(...bytes.slice(offset, offset + length));
}

function positiveNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function providerErrorMessage(status: number, payload: ProviderResponse | null): string {
  const providerMessage =
    typeof payload?.error?.message === "string" ? payload.error.message.toLowerCase() : "";
  if (status === 401 || status === 403) {
    return "OpenRouter rejected the image-generation credentials.";
  }
  if (status === 402 || providerMessage.includes("credit")) {
    return "OpenRouter has insufficient credits for image generation.";
  }
  if (status === 429) return "OpenRouter is rate-limiting image requests. Please retry shortly.";
  if (status === 400) {
    return "OpenRouter rejected this prompt or its reference images. Check the prompt and try again.";
  }
  return "OpenRouter image generation is temporarily unavailable.";
}

function combineTimeoutSignal(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(240_000);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

/** Test helper; clears only the in-memory image request window. */
export function clearImageGenerationQuotaForTests(): void {
  imageGenerationRequests.clear();
}
