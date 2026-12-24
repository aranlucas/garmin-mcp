// Runs the Worker locally for MCP Inspector, with a loopback issuer and no real credentials.
import { fileURLToPath } from "node:url";
import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

export default defineConfig({
  server: { host: "127.0.0.1", port: 5173, strictPort: true },
  plugins: [
    cloudflare({
      persistState: { path: ".wrangler/verify" },
      types: { generate: false },
      config: (loaded) => ({
        ...loaded,
        worker: {
          ...loaded.worker,
          entrypoint: fileURLToPath(new URL("worker.ts", import.meta.url)),
          env: {
            ...loaded.worker.env,
            PUBLIC_URL: { type: "text", value: "http://127.0.0.1:5173" },
            AUTH_ISSUER: { type: "text", value: "http://127.0.0.1:8790/api/auth" },
            AUTH: { type: "worker", worker: "garmin-mcp", exportName: "GarminTokens" },
            GARMIN_PUSH_TOKEN: { type: "text", value: "verify-only-push-credential-0123456789" },
          },
        },
      }),
    }),
  ],
});
