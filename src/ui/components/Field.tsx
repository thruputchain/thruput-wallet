import { EyeIcon, EyeSlashIcon } from "@heroicons/react/16/solid";
import {
  useEffect,
  useId,
  useRef,
  useState,
  type InputHTMLAttributes,
  type ReactNode,
  type SelectHTMLAttributes,
  type TextareaHTMLAttributes,
} from "react";
import { IconButton } from "./Button";

const control =
  "w-full rounded-lg bg-surface px-3 py-2 text-sm/5 text-foreground inset-ring inset-ring-line placeholder:text-muted-foreground focus-visible:outline-2 focus-visible:-outline-offset-1 aria-invalid:inset-ring-destructive";

interface FieldFrameProps {
  label: string;
  hint?: ReactNode;
  error?: string | undefined;
  id: string;
  children: ReactNode;
}

function FieldFrame({ label, hint, error, id, children }: FieldFrameProps) {
  return (
    <div className="grid gap-1.5">
      <label htmlFor={id} className="text-sm/5 font-medium text-foreground">
        {label}
      </label>
      {children}
      {hint && !error && (
        <p id={`${id}-hint`} className="text-sm/5 text-muted-foreground">
          {hint}
        </p>
      )}
      {error && (
        <p
          id={`${id}-error`}
          role="alert"
          className="text-sm/5 text-destructive"
        >
          {error}
        </p>
      )}
    </div>
  );
}

function describedBy(id: string, hint: ReactNode, error?: string) {
  if (error) return `${id}-error`;
  return hint ? `${id}-hint` : undefined;
}

/**
 * Move focus back to a field when it gets an error. A disabled submit button
 * drops focus while a request runs, so keyboard users land on the error.
 */
function useFocusOnError<E extends HTMLElement>(error: string | undefined) {
  const ref = useRef<E>(null);
  useEffect(() => {
    if (error) ref.current?.focus();
  }, [error]);
  return ref;
}

interface TextFieldProps extends Omit<
  InputHTMLAttributes<HTMLInputElement>,
  "id"
> {
  label: string;
  name: string;
  hint?: ReactNode;
  error?: string | undefined;
}

export function TextField({ label, hint, error, ...props }: TextFieldProps) {
  const id = useId();
  const ref = useFocusOnError<HTMLInputElement>(error);
  return (
    <FieldFrame label={label} hint={hint} error={error} id={id}>
      <input
        ref={ref}
        id={id}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy(id, hint, error)}
        className={control}
        {...props}
      />
    </FieldFrame>
  );
}

/** A password field with a button that shows or hides the text. */
export function PasswordField({
  label,
  hint,
  error,
  ...props
}: Omit<TextFieldProps, "type">) {
  const id = useId();
  const ref = useFocusOnError<HTMLInputElement>(error);
  const [visible, setVisible] = useState(false);
  return (
    <FieldFrame label={label} hint={hint} error={error} id={id}>
      <div className="relative">
        <input
          ref={ref}
          id={id}
          type={visible ? "text" : "password"}
          aria-invalid={error ? true : undefined}
          aria-describedby={describedBy(id, hint, error)}
          className={`${control} pr-10`}
          autoComplete="off"
          spellCheck={false}
          {...props}
        />
        <div className="absolute inset-y-0 right-1 flex items-center">
          <IconButton
            label={visible ? "Hide password" : "Show password"}
            onClick={() => setVisible(!visible)}
          >
            {visible ? (
              <EyeSlashIcon className="size-4 fill-current" />
            ) : (
              <EyeIcon className="size-4 fill-current" />
            )}
          </IconButton>
        </div>
      </div>
    </FieldFrame>
  );
}

interface TextAreaFieldProps extends Omit<
  TextareaHTMLAttributes<HTMLTextAreaElement>,
  "id"
> {
  label: string;
  name: string;
  hint?: ReactNode;
  error?: string | undefined;
}

export function TextAreaField({
  label,
  hint,
  error,
  ...props
}: TextAreaFieldProps) {
  const id = useId();
  const ref = useFocusOnError<HTMLTextAreaElement>(error);
  return (
    <FieldFrame label={label} hint={hint} error={error} id={id}>
      <textarea
        ref={ref}
        id={id}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy(id, hint, error)}
        className={`${control} resize-none font-mono`}
        // Keep secrets away from writing assistants and spell checkers.
        spellCheck={false}
        autoCapitalize="none"
        autoComplete="off"
        data-gramm="false"
        {...props}
      />
    </FieldFrame>
  );
}

interface SelectProps extends Omit<
  SelectHTMLAttributes<HTMLSelectElement>,
  "id"
> {
  label: string;
  name: string;
  /** Hide the label visually. Screen readers still read it. */
  hideLabel?: boolean;
  children: ReactNode;
}

/** A native select with a custom chevron. */
export function Select({
  label,
  hideLabel = false,
  children,
  className = "",
  ...props
}: SelectProps) {
  const id = useId();
  return (
    <div className={`grid min-w-0 gap-1.5 ${className}`}>
      <label
        htmlFor={id}
        className={
          hideLabel ? "sr-only" : "text-sm/5 font-medium text-foreground"
        }
      >
        {label}
      </label>
      <div className="inline-grid min-w-0 grid-cols-[1fr_--spacing(8)]">
        <select
          id={id}
          className="col-span-full row-start-1 min-w-0 appearance-none truncate rounded-lg bg-surface py-1.5 pr-8 pl-3 text-sm/5 font-medium text-foreground inset-ring inset-ring-line hover:bg-surface-hover"
          {...props}
        >
          {children}
        </select>
        <svg
          viewBox="0 0 8 5"
          width="8"
          height="5"
          fill="none"
          aria-hidden="true"
          className="pointer-events-none col-start-2 row-start-1 place-self-center stroke-muted-foreground"
        >
          <path d="M.5.5 4 4 7.5.5" />
        </svg>
      </div>
    </div>
  );
}

/** A checkbox with a label. */
export function Checkbox({
  label,
  ...props
}: Omit<InputHTMLAttributes<HTMLInputElement>, "type" | "id"> & {
  label: ReactNode;
  name: string;
}) {
  const id = useId();
  return (
    <div className="flex gap-3">
      <div className="flex h-lh items-center text-sm/5">
        <span className="group inline-grid size-4 grid-cols-1">
          <input
            id={id}
            type="checkbox"
            className="col-start-1 row-start-1 appearance-none rounded-sm border border-line bg-surface checked:border-primary checked:bg-primary focus-visible:outline-2 focus-visible:outline-offset-2 disabled:opacity-50 forced-colors:appearance-auto"
            {...props}
          />
          <svg
            viewBox="0 0 14 14"
            fill="none"
            aria-hidden="true"
            className="pointer-events-none col-start-1 row-start-1 size-7/8 self-center justify-self-center stroke-primary-foreground"
          >
            <path
              d="M3 8L6 11L11 3.5"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              className="group-not-has-checked:opacity-0"
            />
          </svg>
        </span>
      </div>
      <label htmlFor={id} className="text-sm/5 text-foreground">
        {label}
      </label>
    </div>
  );
}

/** An on/off setting, with a label and an optional description. */
export function Switch({
  label,
  description,
  checked,
  disabled,
  onChange,
}: {
  label: string;
  description?: ReactNode;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}) {
  const labelId = useId();
  const descriptionId = useId();
  return (
    <div className="flex items-start justify-between gap-4">
      <div className="grid gap-0.5 text-sm/5">
        <span id={labelId} className="font-medium text-foreground">
          {label}
        </span>
        {description && (
          <span id={descriptionId} className="text-muted-foreground">
            {description}
          </span>
        )}
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-labelledby={labelId}
        aria-describedby={description ? descriptionId : undefined}
        disabled={disabled}
        onClick={() => onChange(!checked)}
        className="group mt-0.5 inline-flex h-5 w-9 shrink-0 items-center rounded-full border border-line bg-surface-hover p-0.5 transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 disabled:opacity-50 aria-checked:border-primary aria-checked:bg-primary"
      >
        <span
          aria-hidden="true"
          className="size-3.5 rounded-full bg-muted-foreground transition-transform group-aria-checked:translate-x-4 group-aria-checked:bg-primary-foreground motion-reduce:transition-none"
        />
      </button>
    </div>
  );
}
