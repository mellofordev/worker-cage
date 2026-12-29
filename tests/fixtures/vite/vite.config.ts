import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";
import { workerCage } from "../../../src/vite.ts";

export default defineConfig({
  plugins: [cloudflare(workerCage({ configPath: "../services/wrangler.jsonc" }))],
});
