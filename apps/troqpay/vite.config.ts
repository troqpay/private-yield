import { resolve } from "node:path";
import { defineConfig } from "vite";

import { ISOLATION, sppPlugin } from "../shared/spp-static.ts";

// TroqPay's screens on the PrivatePay Network, built on the same SDK package
// as any other member's app.
export default defineConfig({
  root: import.meta.dirname,
  plugins: [sppPlugin()],
  resolve: { alias: { "@troqpay/privatepay": resolve(import.meta.dirname, "..", "..", "packages", "sdk", "src", "index.ts") } },
  server: { host: "127.0.0.1", port: 5181, strictPort: true, headers: ISOLATION },
  preview: { host: "127.0.0.1", port: 5181, strictPort: true, headers: ISOLATION },
  build: { outDir: "dist", emptyOutDir: true, target: "es2022" },
});
