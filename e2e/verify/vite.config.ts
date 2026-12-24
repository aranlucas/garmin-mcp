// Runs the Worker locally for MCP Inspector, with a loopback issuer and no real credentials.
// Portless picks the port and sets PORTLESS_URL, the public origin.
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";
import { z } from "zod";

const env = z
  .object({ VERIFY_STATE: z.string().min(1), PORTLESS_URL: z.url(), LOOPBACK: z.url() })
  .parse(process.env);

export default defineConfig({
  // Vite allows one dev server per cache folder.
  cacheDir: join(env.VERIFY_STATE, "vite"),
  plugins: [
    cloudflare({
      persistState: { path: env.VERIFY_STATE },
      // Servers that start together race for the default inspector port.
      inspectorPort: false,
      types: { generate: false },
      config: (loaded) => ({
        ...loaded,
        worker: {
          ...loaded.worker,
          entrypoint: fileURLToPath(new URL("worker.ts", import.meta.url)),
          env: {
            ...loaded.worker.env,
            PUBLIC_URL: { type: "text", value: env.PORTLESS_URL },
            AUTH_ISSUER: { type: "text", value: `${env.LOOPBACK}/api/auth` },
            GARMIN_GATEWAY_CLIENT_SECRET: { type: "text", value: "verify-only+client/secret=" },
            GARMIN_PUSH_TOKEN: { type: "text", value: "verify-only-push-credential-0123456789" },
          },
        },
      }),
    }),
  ],
});
