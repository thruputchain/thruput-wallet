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
  targetBrowsers: ["chrome"],
  manifestVersion: 3,
  manifest: ({ command }) => ({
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
    minimum_chrome_version: "120",
  }),
});
