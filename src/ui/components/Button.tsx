import type { ButtonHTMLAttributes } from "react";

type Variant = "primary" | "secondary" | "ghost" | "danger";
type Size = "md" | "sm";

const variants: Record<Variant, string> = {
  primary:
    "bg-primary font-semibold text-primary-foreground hover:bg-primary-hover disabled:opacity-50",
  secondary:
    "bg-surface font-medium text-foreground inset-ring inset-ring-line hover:bg-surface-hover disabled:opacity-50",
  ghost: "font-medium text-foreground hover:bg-surface disabled:opacity-50",
  danger:
    "bg-surface font-medium text-destructive inset-ring inset-ring-line hover:bg-surface-hover disabled:opacity-50",
};

// Two heights only: 36px and 28px.
const sizes: Record<Size, string> = {
  md: "rounded-lg px-3 py-2 text-sm/5",
  sm: "rounded-md px-2.5 py-1 text-sm/5",
};

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: Variant;
  size?: Size;
}

/** A button. Pass `type="submit"` inside forms; it is `button` otherwise. */
export function Button({
  variant = "secondary",
  size = "md",
  type = "button",
  className = "",
  ...props
}: ButtonProps) {
  return (
    <button
      type={type}
      className={`inline-flex items-center justify-center gap-1.5 ${sizes[size]} ${variants[variant]} ${className}`}
      {...props}
    />
  );
}

/** An icon-only button. `label` is read by screen readers and shown as a tooltip. */
export function IconButton({
  label,
  className = "",
  children,
  ...props
}: Omit<ButtonHTMLAttributes<HTMLButtonElement>, "aria-label"> & {
  label: string;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      className={`relative inline-flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-surface hover:text-foreground disabled:opacity-50 ${className}`}
      {...props}
    >
      {children}
      <span
        aria-hidden="true"
        className="absolute top-1/2 left-1/2 size-[max(100%,3rem)] -translate-1/2 pointer-fine:hidden"
      />
    </button>
  );
}
