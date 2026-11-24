import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "wxt";

// Extension pages may only run bundled scripts. RPC goes to HTTPS hosts, or to
// a local node over plain HTTP (see the design: "No host permissions").
const contentSecurityPolicy = [
  "script-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "connect-src 'self' https: http://localhost:* http://127.0.0.1:*",
].join("; ");

export default defineConfig({
  srcDir: "src",
  // Explicit imports keep every dependency visible in the source.
  imports: false,
  modules: ["@wxt-dev/module-react"],
  vite: () => ({ plugins: [tailwindcss()] }),
  targetBrowsers: ["chrome", "firefox"],
  // Firefox defaults to MV2 in WXT. Build MV3 for both browsers.
  manifestVersion: 3,
  manifest: ({ browser }) => ({
    name: "Thruput Wallet",
    description:
      "The Thruput wallet. Hold your keys, connect to Thruput apps, and approve every transaction.",
    permissions: ["storage", "alarms"],
    action: { default_title: "Thruput Wallet" },
    content_security_policy: { extension_pages: contentSecurityPolicy },
    ...(browser === "chrome" && { minimum_chrome_version: "120" }),
    ...(browser === "firefox" && {
      browser_specific_settings: {
        gecko: {
          id: "wallet@thruput.network",
          strict_min_version: "128.0",
          data_collection_permissions: { required: ["none"] },
        },
      },
    }),
  }),
});
