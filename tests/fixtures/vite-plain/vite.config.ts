import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [
    cloudflare({
      configPath: "../../../examples/worker/wrangler.jsonc",
      persistState: false,
      remoteBindings: false,
      inspectorPort: false,
    }),
  ],
});
