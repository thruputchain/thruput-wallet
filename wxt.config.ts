import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "wxt";

// Extension pages load only bundled files: scripts, styles, fonts and images
// all come from the extension. RPC goes to HTTPS hosts, or to a local node
// over plain HTTP (see the design: "No host permissions").
const policy = [
  "script-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "connect-src 'self' https: http://localhost:* http://127.0.0.1:*",
];
const contentSecurityPolicy = ["default-src 'self'", ...policy].join("; ");
// The dev server injects styles as inline `<style>` elements, so development
// builds leave out `default-src`. WXT adds the dev server to `script-src`
// itself.
const devContentSecurityPolicy = policy.join("; ");

export default defineConfig({
  srcDir: "src",
  // Explicit imports keep every dependency visible in the source.
  imports: false,
  modules: ["@wxt-dev/module-react"],
  vite: () => ({ plugins: [tailwindcss()] }),
  targetBrowsers: ["chrome", "firefox"],
  // The Firefox sources zip must rebuild the same extension, so it keeps the
  // Node version and npm settings, and nothing local or generated.
  zip: {
    dotSources: true,
    excludeSources: [
      // In a git worktree, .git is a file.
      ".git",
      ".git/**",
      ".github/**",
      ".wxt/**",
      ".output/**",
      ".env*",
      "web-ext-artifacts/**",
      // The built test dapp, which the e2e tests make.
      "e2e/dapp/dist/**",
    ],
  },
  // Firefox defaults to MV2 in WXT. Build MV3 for both browsers.
  manifestVersion: 3,
  manifest: ({ browser, command }) => ({
    name: "Thruput Wallet",
    description:
      "The Thruput wallet. Hold your keys, connect to Thruput apps, and approve every transaction.",
    permissions: ["storage", "alarms"],
    action: {
      default_title: "Thruput Wallet",
      default_icon: { 16: "icon/16.png", 32: "icon/32.png" },
    },
    content_security_policy: {
      extension_pages:
        command === "serve" ? devContentSecurityPolicy : contentSecurityPolicy,
    },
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
