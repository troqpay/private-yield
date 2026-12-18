import { defineConfig } from "vite";

import { ISOLATION, sppPlugin } from "../shared/spp-static.ts";

// The reference client uses the network only through the SDK package, as
// published on npm (@umbufi/sdk).
export default defineConfig({
  root: import.meta.dirname,
  plugins: [sppPlugin()],
  server: { host: "127.0.0.1", port: 5180, strictPort: true, headers: ISOLATION },
  preview: { host: "127.0.0.1", port: 5180, strictPort: true, headers: ISOLATION },
  build: { outDir: "dist", emptyOutDir: true, target: "es2022" },
});
