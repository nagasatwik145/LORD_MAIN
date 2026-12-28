import { describe, expect, it } from "vitest";
import { isImageGenerationPrompt, requestedImageCount } from "./image-intent";

describe("image-generation intent", () => {
  it("recognizes direct creation prompts and image edits", () => {
    expect(isImageGenerationPrompt("Create an image of a red fox")).toBe(true);
    expect(isImageGenerationPrompt("Draw a red fox")).toBe(true);
    expect(isImageGenerationPrompt("Edit this", true)).toBe(true);
  });

  it("does not route ordinary text requests to image generation", () => {
    expect(isImageGenerationPrompt("Create a study plan")).toBe(false);
    expect(isImageGenerationPrompt("Explain how image compression works")).toBe(false);
  });

  it("limits multi-image requests to the supported four-image cap", () => {
    expect(requestedImageCount("Make 3 images of autumn leaves")).toBe(3);
    expect(requestedImageCount("Generate 12 variations")).toBe(4);
    expect(requestedImageCount("Create a landscape")).toBe(1);
  });
});
