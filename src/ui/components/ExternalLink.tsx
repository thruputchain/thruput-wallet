import type { ReactNode } from "react";

/**
 * A link that opens a page outside the wallet in a new tab. The opened page
 * gets no reference to the wallet, and screen readers hear that it opens a
 * new tab.
 */
export function ExternalLink({
  href,
  label,
  className,
  children,
}: {
  href: string;
  /** What the link opens, when its text alone does not say. */
  label?: string;
  className: string;
  children: ReactNode;
}) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className={className}
    >
      {label ? <span aria-hidden="true">{children}</span> : children}
      <span className="sr-only">
        {label ? `${label} ` : ""}(opens in a new tab)
      </span>
    </a>
  );
}
