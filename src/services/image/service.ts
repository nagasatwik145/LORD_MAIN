import { supabase } from "@/integrations/supabase/client";

/** A gallery record as stored in the `generated_images` table. */
export interface ImageRecord {
  id: string;
  image_url: string;
  prompt: string;
  revised_prompt: string | null;
  negative_prompt: string | null;
  model: string;
  width: number | null;
  height: number | null;
  aspect_ratio: string | null;
  seed: number | null;
  is_favorite: boolean;
  created_at: string;
  conversation_id?: string | null;
  project_id?: string | null;
}

export const ImageService = {
  async getHistory(limit = 100): Promise<ImageRecord[]> {
    const { data, error } = await supabase
      .from("generated_images")
      .select("*")
      .order("created_at", { ascending: false })
      .limit(limit);
    if (error) throw error;
    return (data as ImageRecord[]) ?? [];
  },

  async deleteImage(id: string): Promise<void> {
    const { data: image, error: lookupError } = await supabase
      .from("generated_images")
      .select("image_url")
      .eq("id", id)
      .maybeSingle();
    if (lookupError) throw lookupError;
    const storagePath = image?.image_url ? getImageStoragePath(image.image_url) : null;
    if (storagePath) {
      const { error: storageError } = await supabase.storage.from("images").remove([storagePath]);
      if (storageError) throw storageError;
    }
    const { error } = await supabase.from("generated_images").delete().eq("id", id);
    if (error) throw error;
  },

  async favoriteImage(id: string, favorite: boolean): Promise<void> {
    const { error } = await supabase
      .from("generated_images")
      .update({ is_favorite: favorite })
      .eq("id", id);
    if (error) throw error;
  },

  /** Trigger a browser download for an image URL (data: or remote). */
  downloadImage(url: string, filename = "lordai-image.png"): void {
    if (typeof window === "undefined") return;
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.rel = "noreferrer";
    if (url.startsWith("data:")) {
      a.click();
      return;
    }
    a.target = "_blank";
    a.click();
  },
};

function getImageStoragePath(imageUrl: string): string | null {
  let url: URL;
  try {
    url = new URL(imageUrl);
  } catch {
    return null;
  }
  const marker = "/storage/v1/object/public/images/";
  const markerIndex = url.pathname.indexOf(marker);
  if (markerIndex < 0) return null;
  let path: string;
  try {
    path = decodeURIComponent(url.pathname.slice(markerIndex + marker.length));
  } catch {
    throw new Error("Generated image URL has an invalid storage path.");
  }
  if (!path || path.split("/").includes("..")) {
    throw new Error("Generated image URL has an invalid storage path.");
  }
  return path;
}
