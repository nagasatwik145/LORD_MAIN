const IMAGE_ACTION =
  /\b(?:generate|create|draw|paint|illustrate|render|make|design|edit|modify|transform)\b/i;
const IMAGE_SUBJECT =
  /\b(?:image|picture|photo|photograph|portrait|artwork|illustration|logo|wallpaper|graphic|visual|cover art)\b/i;

export function isImageGenerationPrompt(prompt: string, hasImageReference = false): boolean {
  const action = IMAGE_ACTION.test(prompt);
  if (!action) return false;
  return (
    IMAGE_SUBJECT.test(prompt) ||
    /\b(?:draw|paint|illustrate|render)\b/i.test(prompt) ||
    hasImageReference
  );
}

export function requestedImageCount(prompt: string): number {
  const match = prompt.match(
    /\b(\d{1,2})\s+(?:images?|pictures?|photos?|variations?|versions?)\b/i,
  );
  if (!match) return 1;
  return Math.min(4, Math.max(1, Number(match[1])));
}
