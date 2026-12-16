import { useState } from "react";

/**
 * Password input with a show/hide eye toggle — the Office port of the
 * phone app's auth-screen toggle (Danny, Dec 16 2026: "an option to view
 * the password as i type"; approved for Office the same day).
 *
 * Same behavior contract as the phone app, in Office's own idiom:
 * masked by default, the toggle is a real type="button" (never submits),
 * tapping it keeps focus in the field (mousedown preventDefault) and
 * never touches the controlled value, and the accessible label follows
 * state ("Show password" / "Hide password" — Office's UI is English-only,
 * so there is no ES string table to mirror here). Icons are stroke-style
 * inline SVG matching Office's existing icon idiom (cf. Marketplace).
 * The component unmounts with its form/mode, which is what re-masks it —
 * same net effect as the phone app's re-mask on auth-mode switch.
 */
export function PasswordField({
  value,
  onChange,
  autoComplete,
  required = false,
  minLength,
  placeholder,
}: {
  value: string;
  onChange: (value: string) => void;
  autoComplete: string;
  required?: boolean;
  minLength?: number;
  placeholder?: string;
}) {
  const [visible, setVisible] = useState(false);
  return (
    <span className="password-field">
      <input
        type={visible ? "text" : "password"}
        autoComplete={autoComplete}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        required={required}
        minLength={minLength}
        placeholder={placeholder}
      />
      <button
        type="button"
        className="password-toggle"
        aria-label={visible ? "Hide password" : "Show password"}
        aria-pressed={visible}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => setVisible((v) => !v)}
      >
        {visible ? <EyeOffIcon /> : <EyeIcon />}
      </button>
    </span>
  );
}

function EyeIcon() {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  );
}

function EyeOffIcon() {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94" />
      <path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19" />
      <path d="M14.12 14.12A3 3 0 1 1 9.88 9.88" />
      <line x1="1" y1="1" x2="23" y2="23" />
    </svg>
  );
}
