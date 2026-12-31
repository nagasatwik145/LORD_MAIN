import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import tsconfigPaths from "vite-tsconfig-paths";
import { defineConfig as defineViteConfig, type ConfigEnv } from "vite";
import { defineConfig as defineLovableConfig } from "@lovable.dev/vite-tanstack-config";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";

// Locally we build a self-contained Node server + static client into `dist/`
// (nitro disabled). On Vercel, set NITRO_PRESET=vercel (see vercel.json) so the
// build emits a Vercel Build Output API with SSR and the /api routes.
const nitroPreset = process.env.NITRO_PRESET;
const requestedPort = Number(
  process.env.PORT ?? process.env.VITE_PORT ?? process.env.SERVER_PORT ?? 8080,
);
const localPort = Number.isInteger(requestedPort) && requestedPort > 0 ? requestedPort : 8080;
const nitroOptions = nitroPreset ? { preset: nitroPreset, traceDeps: ["typescript"] } : false;

const buildAndPreviewConfig = defineLovableConfig({
  ...(process.env.LORD_ANDROID_BUILD === "1"
    ? {
        tanstackStart: {
          spa: {
            enabled: true,
            maskPath: "/",
            prerender: { outputPath: "/index", crawlLinks: false },
          },
        },
      }
    : {}),
  vite: {
    base: "/",
    server: { host: "0.0.0.0", port: localPort, strictPort: true },
    preview: { host: "0.0.0.0", port: localPort, strictPort: true },
  },
  nitro: nitroOptions,
});

export default defineViteConfig(async (env: ConfigEnv) => {
  // The wrapper's importProtection transform stalls Vite's first SSR module
  // fetch on this route graph. Keep wrapper config for build/preview; use the
  // same app plugins without that transform for the dev server.
  if (env.command === "serve" && !env.isPreview) {
    return {
      base: "/",
      plugins: [
        tsconfigPaths({ projects: ["./tsconfig.json"] }),
        tailwindcss(),
        tanstackStart(),
        react(),
      ],
      server: { host: "0.0.0.0", port: localPort, strictPort: true },
    };
  }

  return buildAndPreviewConfig(env);
});
