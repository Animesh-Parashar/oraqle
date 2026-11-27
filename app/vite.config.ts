import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// BASE_PATH lets the same build run at "/" locally and at "/<repo>/" on GitHub Pages.
// e.g. BASE_PATH=/oraqle/ npm run build
export default defineConfig({
  base: process.env.BASE_PATH ?? "./",
  plugins: [react()],
  build: { target: "es2022", chunkSizeWarningLimit: 1500 },
  optimizeDeps: { esbuildOptions: { target: "es2022" } },
});
