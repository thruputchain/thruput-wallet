import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { ApprovalApp } from "@/ui/approval/ApprovalApp";
import "@/ui/styles.css";

document.documentElement.dataset.view = "window";

const root = document.getElementById("root");
if (!root) throw new Error("Missing #root element");

createRoot(root).render(
  <StrictMode>
    <ApprovalApp />
  </StrictMode>,
);
