import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App, inTab } from "@/ui/App";
import "@/ui/styles.css";

document.documentElement.dataset.view = inTab ? "tab" : "popup";

const root = document.getElementById("root");
if (!root) throw new Error("Missing #root element");

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
