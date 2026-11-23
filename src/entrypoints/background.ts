import { defineBackground } from "wxt/utils/define-background";

// The background owns keys, RPC and storage (GH-717). It runs as a service
// worker in Chrome and as an event page in Firefox, so it must not keep state
// that it cannot rebuild from storage.
export default defineBackground({
  type: "module",
  main() {},
});
