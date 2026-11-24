import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

/** The test dapp: a small page that uses the wallet like a real app. */
export default defineConfig({
  root: import.meta.dirname,
  plugins: [react()],
  build: { outDir: "dist", emptyOutDir: true },
  logLevel: "warn",
});
