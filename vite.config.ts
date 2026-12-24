import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [cloudflare()],
  // Source maps still resolve Workers Logs stack traces.
  build: { minify: true },
  // Keep a predictable URL for local development.
  server: { port: 5173, strictPort: true },
});
