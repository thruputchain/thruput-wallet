import { MIN_PASSWORD_LENGTH } from "@/shared/password";
import { PasswordField } from "./Field";

/** Whether a new password and its repeat can be used. */
export function newPasswordValid(password: string, repeat: string): boolean {
  return password.length >= MIN_PASSWORD_LENGTH && password === repeat;
}

/**
 * A new password and its repeat, with the vault's rule. Errors show after the
 * user tries to submit (`touched`).
 */
export function NewPasswordFields({
  label,
  password,
  repeat,
  onPassword,
  onRepeat,
  touched,
  autoFocus,
}: {
  /** The label of the first field, such as "New password". */
  label: string;
  password: string;
  repeat: string;
  onPassword: (value: string) => void;
  onRepeat: (value: string) => void;
  touched: boolean;
  autoFocus?: boolean;
}) {
  const rule = `Use at least ${MIN_PASSWORD_LENGTH} characters.`;
  return (
    <>
      <PasswordField
        label={label}
        name="password"
        autoComplete="new-password"
        {...(autoFocus && { autoFocus })}
        value={password}
        onChange={(event) => onPassword(event.target.value)}
        hint={`${rule} A longer password is stronger.`}
        error={
          touched && password.length < MIN_PASSWORD_LENGTH ? rule : undefined
        }
      />
      <PasswordField
        label={`Repeat the ${label.toLowerCase()}`}
        name="repeat"
        autoComplete="new-password"
        value={repeat}
        onChange={(event) => onRepeat(event.target.value)}
        error={
          touched && repeat !== password
            ? "The passwords do not match."
            : undefined
        }
      />
    </>
  );
}
