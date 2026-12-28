import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import type { SupabaseClient } from "@supabase/supabase-js";
import { requireSupabaseRequestAuth } from "@/integrations/supabase/auth-middleware";
import type { Database, Json } from "@/integrations/supabase/types";
import { apiErrorResponse } from "@/lib/api-error";
import { hasProEntitlement } from "@/lib/billing/entitlements.server";
import { readEnvApiKey } from "@/lib/env.server";
import {
  OPENROUTER_IMAGE_MODEL_OPTIONS,
  type OpenRouterSelectableImageModelId,
} from "@/lib/ai/openrouter-models";
import {
  claimImageGenerationQuota,
  generateOpenRouterImages,
  ImageGenerationError,
  type ImageGenerationReference,
} from "@/services/image/generation.server";

const imageModelIds = OPENROUTER_IMAGE_MODEL_OPTIONS.map((model) => model.id) as [
  OpenRouterSelectableImageModelId,
  ...OpenRouterSelectableImageModelId[],
];
const aspectRatios = ["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3"] as const;
const MAX_REFERENCE_PAYLOAD_BYTES = 16 * 1024 * 1024;
const ImageGenerationRequestSchema = z.object({
  conversationId: z.string().uuid(),
  messageId: z.string().uuid(),
  modelId: z.enum(imageModelIds),
  prompt: z.string().trim().min(1).max(4_000),
  count: z.number().int().min(1).max(4),
  aspectRatio: z.enum(aspectRatios).default("1:1"),
  references: z
    .array(
      z.object({
        mediaType: z.enum(["image/png", "image/jpeg", "image/webp"]),
        dataUrl: z.string().max(12 * 1024 * 1024),
      }),
    )
    .max(4)
    .default([]),
});

interface ImageGenerationMessageData {
  status: "running" | "success" | "error";
  images?: Array<{
    url: string;
    mimeType: string;
    width: number;
    height: number;
    alt: string;
  }>;
  message?: string;
}

interface ImageRouteContext {
  userId?: string;
  claims?: { email?: string; email_confirmed_at?: string | null };
  supabase?: SupabaseClient<Database>;
}

interface ImageRequestHandlerArgs {
  request: Request;
  context: unknown;
}

export const Route = createFileRoute("/api/images/generate")({
  server: {
    middleware: [requireSupabaseRequestAuth],
    handlers: {
      POST: async ({ request, context }: ImageRequestHandlerArgs) => {
        const requestId = crypto.randomUUID();
        const auth = context as ImageRouteContext;
        if (!auth.userId || !auth.supabase || auth.userId.startsWith("guest:")) {
          return apiErrorResponse(401, "AI_AUTH_ERROR", "Sign in to generate images.", requestId);
        }
        const userId = auth.userId;
        const supabaseClient = auth.supabase;

        let body: unknown;
        try {
          body = await request.json();
        } catch {
          return apiErrorResponse(
            400,
            "INVALID_REQUEST",
            "Request body must be valid JSON.",
            requestId,
          );
        }
        const parsed = ImageGenerationRequestSchema.safeParse(body);
        if (!parsed.success) {
          const invalidReferences = parsed.error.issues.some(
            (issue) => issue.path[0] === "references",
          );
          return apiErrorResponse(
            400,
            "INVALID_REQUEST",
            invalidReferences
              ? "Reference editing supports PNG, JPEG, or WebP images."
              : "Provide a prompt and valid image-generation options.",
            requestId,
          );
        }
        const input = parsed.data;
        const references: ImageGenerationReference[] = input.references;
        const referenceBytes = references.reduce(
          (total, reference) => total + reference.dataUrl.length,
          0,
        );
        if (
          referenceBytes > MAX_REFERENCE_PAYLOAD_BYTES ||
          references.some(
            (reference) =>
              !reference.dataUrl.startsWith(`data:${reference.mediaType};base64,`) ||
              !/^[A-Za-z0-9+/]+=*$/.test(reference.dataUrl.split(",", 2)[1] ?? ""),
          )
        ) {
          return apiErrorResponse(
            413,
            "INVALID_REQUEST",
            "Reference images must be valid PNG, JPEG, or WebP files under the size limit.",
            requestId,
          );
        }
        const model = OPENROUTER_IMAGE_MODEL_OPTIONS.find((option) => option.id === input.modelId);
        if (!model || references.length > model.maxReferenceImages) {
          return apiErrorResponse(
            400,
            "INVALID_REQUEST",
            "The selected model cannot use that number of reference images.",
            requestId,
          );
        }

        let isPro = false;
        try {
          isPro = await hasProEntitlement({
            id: userId,
            ...(auth.claims ?? {}),
          });
        } catch (error) {
          console.error("Image entitlement check failed.", error);
          return apiErrorResponse(
            503,
            "AI_UPSTREAM_ERROR",
            "Could not verify image-generation access. Please retry.",
            requestId,
          );
        }
        if (!isPro) {
          return apiErrorResponse(
            403,
            "PRO_REQUIRED",
            "Image generation is available to LORD Pro subscribers.",
            requestId,
          );
        }
        const apiKey = readEnvApiKey("OPENROUTER_API_KEY");
        if (!apiKey) {
          return apiErrorResponse(
            503,
            "AI_NOT_CONFIGURED",
            "OpenRouter image generation is not configured on this server.",
            requestId,
          );
        }
        if (!claimImageGenerationQuota(userId, input.count)) {
          return apiErrorResponse(
            429,
            "AI_RATE_LIMITED",
            "Image generation is limited to eight images per minute. Please retry shortly.",
            requestId,
          );
        }

        const { data: conversation, error: conversationError } = await supabaseClient
          .from("conversations")
          .select("id")
          .eq("id", input.conversationId)
          .eq("user_id", userId)
          .maybeSingle();
        if (conversationError) {
          console.error("Could not verify image-generation conversation.", conversationError);
          return apiErrorResponse(
            503,
            "DB_ERROR",
            "Could not verify this conversation.",
            requestId,
          );
        }
        if (!conversation) {
          return apiErrorResponse(404, "NOT_FOUND", "The conversation was not found.", requestId);
        }

        const { data: assistantMessage, error: messageError } = await supabaseClient
          .from("messages")
          .select("id,metadata,role")
          .eq("id", input.messageId)
          .eq("conversation_id", input.conversationId)
          .eq("user_id", userId)
          .maybeSingle();
        const messageMetadata = assistantMessage?.metadata as {
          imageGeneration?: { status?: unknown };
        } | null;
        if (
          messageError ||
          !assistantMessage ||
          assistantMessage.role !== "assistant" ||
          messageMetadata?.imageGeneration?.status !== "running"
        ) {
          return apiErrorResponse(
            404,
            "NOT_FOUND",
            "The image-generation message was not found.",
            requestId,
          );
        }

        const startedAt = Date.now();
        const savedImages: NonNullable<ImageGenerationMessageData["images"]> = [];
        let partialMessage: string | undefined;
        try {
          const result = await generateOpenRouterImages({
            apiKey,
            modelId: input.modelId,
            prompt: input.prompt,
            count: input.count,
            aspectRatio: input.aspectRatio,
            references,
            signal: request.signal,
            onImage: async (asset) => {
              const imageId = crypto.randomUUID();
              const extension = fileExtension(asset.mimeType);
              const storagePath = `generated/${userId}/${input.conversationId}/${input.messageId}/${imageId}.${extension}`;
              const { error: uploadError } = await supabaseClient.storage
                .from("images")
                .upload(storagePath, Buffer.from(asset.bytes), {
                  cacheControl: "31536000",
                  contentType: asset.mimeType,
                  upsert: false,
                });
              if (uploadError) {
                console.error("Generated image storage upload failed.", {
                  requestId,
                  status: uploadError.name,
                });
                throw new Error("Could not save the generated image to storage.");
              }
              const imageUrl = supabaseClient.storage.from("images").getPublicUrl(storagePath)
                .data.publicUrl;
              const { error: recordError } = await supabaseClient.from("generated_images").insert({
                id: imageId,
                user_id: userId,
                conversation_id: input.conversationId,
                message_id: input.messageId,
                prompt: input.prompt,
                model: input.modelId,
                provider: "openrouter",
                width: asset.width,
                height: asset.height,
                aspect_ratio: input.aspectRatio,
                image_url: imageUrl,
                generation_time_ms: Date.now() - startedAt,
                estimated_cost: asset.costUsd ?? 0,
                success: true,
              });
              if (recordError) {
                await supabaseClient.storage.from("images").remove([storagePath]);
                console.error("Generated image record insert failed.", {
                  requestId,
                  code: recordError.code,
                });
                throw new Error("Could not save the generated image to your history.");
              }
              savedImages.push({
                url: imageUrl,
                mimeType: asset.mimeType,
                width: asset.width,
                height: asset.height,
                alt: input.prompt,
              });
              const progressMessage = `Generated ${savedImages.length} of ${input.count} image${input.count === 1 ? "" : "s"}…`;
              const { error: progressError } = await supabaseClient
                .from("messages")
                .update({
                  content: progressMessage,
                  metadata: {
                    imageGeneration: {
                      status: "running",
                      images: savedImages,
                      message: progressMessage,
                    },
                  },
                  message_type: "image",
                  streaming: false,
                })
                .eq("id", input.messageId)
                .eq("user_id", userId);
              if (progressError) {
                console.error("Could not persist image-generation progress.", {
                  requestId,
                  code: progressError.code,
                });
                throw new Error("Could not update image-generation progress.");
              }
            },
          });
          partialMessage = result.message;

          const metadata: Json = {
            imageGeneration: {
              status: "success",
              images: savedImages,
              ...(partialMessage ? { message: partialMessage } : {}),
            },
          };
          const { error: updateError } = await supabaseClient
            .from("messages")
            .update({
              content: `Generated ${savedImages.length} image${savedImages.length === 1 ? "" : "s"}.`,
              metadata,
              message_type: "image",
              streaming: false,
            })
            .eq("id", input.messageId)
            .eq("user_id", userId);
          if (updateError) throw new Error("Generated images, but could not update chat history.");
          const { error: conversationUpdateError } = await supabaseClient
            .from("conversations")
            .update({ last_message_at: new Date().toISOString() })
            .eq("id", input.conversationId)
            .eq("user_id", userId);
          if (conversationUpdateError) {
            console.error("Could not update conversation activity after image generation.", {
              requestId,
              code: conversationUpdateError.code,
            });
          }
          return Response.json(
            {
              status: "success",
              messageId: input.messageId,
              images: savedImages,
              ...(partialMessage ? { message: partialMessage } : {}),
            },
            { headers: { "Cache-Control": "no-store" } },
          );
        } catch (error) {
          const message =
            error instanceof ImageGenerationError
              ? error.message
              : error instanceof Error
                ? error.message
                : "Image generation could not be completed. Please retry.";
          const status = error instanceof ImageGenerationError ? error.status : 502;
          const metadata: Json = {
            imageGeneration: {
              status: savedImages.length ? "success" : "error",
              ...(savedImages.length ? { images: savedImages } : {}),
              message:
                savedImages.length > 0
                  ? `Generated ${savedImages.length} image${savedImages.length === 1 ? "" : "s"}; the remaining images could not be saved.`
                  : message,
            },
          };
          const { error: failureUpdateError } = await supabaseClient
            .from("messages")
            .update({
              content: savedImages.length
                ? `Generated ${savedImages.length} image${savedImages.length === 1 ? "" : "s"}.`
                : "",
              metadata,
              message_type: "image",
              streaming: false,
            })
            .eq("id", input.messageId)
            .eq("user_id", userId);
          if (failureUpdateError) {
            console.error("Could not persist image-generation failure state.", {
              requestId,
              code: failureUpdateError.code,
            });
          }
          console.error("Image generation request failed.", {
            requestId,
            model: input.modelId,
            status,
          });
          if (savedImages.length > 0 && !failureUpdateError) {
            return Response.json(
              {
                status: "success",
                messageId: input.messageId,
                images: savedImages,
                message: `Generated ${savedImages.length} image${savedImages.length === 1 ? "" : "s"}; the remaining images could not be saved.`,
              },
              { headers: { "Cache-Control": "no-store" } },
            );
          }
          if (savedImages.length > 0) {
            return apiErrorResponse(
              503,
              "DB_ERROR",
              "Images were created but could not be saved to chat history.",
              requestId,
            );
          }
          return apiErrorResponse(
            status,
            status === 401 || status === 403
              ? "AI_AUTH_ERROR"
              : status === 402
                ? "AI_CREDITS_EXHAUSTED"
                : status === 429
                  ? "AI_RATE_LIMITED"
                  : status === 408 || status === 504
                    ? "AI_TIMEOUT"
                    : "AI_UPSTREAM_ERROR",
            message,
            requestId,
          );
        }
      },
    },
  },
});

function fileExtension(mimeType: string): string {
  switch (mimeType) {
    case "image/jpeg":
      return "jpg";
    case "image/webp":
      return "webp";
    case "image/gif":
      return "gif";
    default:
      return "png";
  }
}
