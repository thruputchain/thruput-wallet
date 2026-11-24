import {
  ExclamationTriangleIcon,
  InformationCircleIcon,
  XCircleIcon,
} from "@heroicons/react/16/solid";
import type { ReactNode } from "react";

type Tone = "info" | "warning" | "error";

const tones: Record<
  Tone,
  { icon: typeof InformationCircleIcon; fill: string }
> = {
  info: { icon: InformationCircleIcon, fill: "fill-muted-foreground" },
  warning: { icon: ExclamationTriangleIcon, fill: "fill-warning" },
  error: { icon: XCircleIcon, fill: "fill-destructive" },
};

/** A short message in a well. Errors are announced to screen readers. */
export function Notice({
  tone = "info",
  children,
}: {
  tone?: Tone;
  children: ReactNode;
}) {
  const { icon: Icon, fill } = tones[tone];
  return (
    <div
      role={tone === "error" ? "alert" : undefined}
      className="flex gap-2 rounded-lg bg-surface p-3 text-sm/5 text-foreground"
    >
      <Icon aria-hidden="true" className={`h-lh size-4 shrink-0 ${fill}`} />
      <div className="grid min-w-0 gap-2">{children}</div>
    </div>
  );
}
