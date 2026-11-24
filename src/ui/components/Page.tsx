import { ArrowLeftIcon } from "@heroicons/react/16/solid";
import type { ReactNode } from "react";
import { IconButton } from "./Button";

/** A screen with a title and an optional back button. */
export function Page({
  title,
  description,
  onBack,
  children,
}: {
  title: string;
  description?: ReactNode;
  onBack?: () => void;
  children: ReactNode;
}) {
  return (
    <section className="grid gap-5" aria-labelledby="page-title">
      <div className="grid gap-1">
        <div className="flex items-center gap-1">
          {onBack && (
            <IconButton label="Back" onClick={onBack} className="-ml-2">
              <ArrowLeftIcon className="size-4 fill-current" />
            </IconButton>
          )}
          <h1
            id="page-title"
            className="text-lg font-semibold text-balance text-foreground"
          >
            {title}
          </h1>
        </div>
        {description && (
          <p className="text-sm/5 text-pretty text-muted-foreground">
            {description}
          </p>
        )}
      </div>
      {children}
    </section>
  );
}

/** A list of rows separated by subtle dividers. */
export function RowList({ children }: { children: ReactNode }) {
  return (
    <ul role="list" className="divide-y divide-line">
      {children}
    </ul>
  );
}

/** A row that opens another page. */
export function LinkRow({
  label,
  detail,
  onClick,
}: {
  label: string;
  detail?: string;
  onClick: () => void;
}) {
  return (
    <li>
      <button
        type="button"
        onClick={onClick}
        className="-mx-2 flex w-[calc(100%+--spacing(4))] items-center justify-between gap-3 rounded-md p-2 text-left text-sm/5 hover:bg-surface"
      >
        <span className="font-medium text-foreground">{label}</span>
        {detail && (
          <span className="min-w-0 truncate text-muted-foreground">
            {detail}
          </span>
        )}
      </button>
    </li>
  );
}
