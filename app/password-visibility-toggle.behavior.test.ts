// Show/hide password toggle (Danny, Dec 16 2026, from the signup screen:
// "can we have an option to view the password as i type. Most login pages
// have it.").
//
// The phone app has exactly ONE password input — the AuthScreen field
// shared by sign-in (current-password), sign-up and password-reset
// (new-password). It now carries an eye / eye-off toggle button in the
// app's custom glyph family: type="button" (never submits), aria-label
// Show/Hide password (EN + ES), aria-pressed tracks state. Default is
// masked; the value is controlled state so toggling never loses typed
// text; pointer taps keep focus in the field (mousedown preventDefault);
// every auth-mode switch re-masks. autoComplete and validation untouched.
//
// Static client pins. Run from app/:  bun password-visibility-toggle.behavior.test.ts
import { readFile } from "node:fs/promises";

let failures = 0;
function check(name: string, cond: boolean, detail = "") {
  if (cond) console.log(`  ok - ${name}`);
  else { failures++; console.error(`FAIL - ${name}${detail ? ` :: ${detail}` : ""}`); }
}

const APP = await readFile("client/src/App.tsx", "utf8");
const CSS = await readFile("client/src/theme.css", "utf8");

// The one password field, now visibility-driven.
check("password input type is driven by the visibility state",
  APP.includes('type={pwVisible ? "text" : "password"}'));
check("no bare always-masked password input remains in the client",
  !APP.includes('type="password"'));
check("the field still covers sign-in, sign-up and reset modes",
  APP.includes('(mode === "login" || mode === "signup" || mode === "reset")'));
check("typed value is the same controlled state across toggles",
  APP.includes("value={password} onChange={(e) => setPassword(e.target.value)}"));
check("autoComplete mapping is unchanged (current-password vs new-password)",
  APP.includes('autoComplete={mode === "login" ? "current-password" : "new-password"}'));

// Toggle state: masked by default, re-masked on every mode switch.
check("visibility defaults to masked",
  APP.includes("const [pwVisible, setPwVisible] = useState(false);"));
check("switching auth modes re-masks the password",
  APP.includes("useEffect(() => { setPwVisible(false); }, [mode]);"));

// The toggle button itself.
check("toggle is a real button that never submits the form",
  APP.includes('<button type="button" className="auth-password-toggle"'));
check("toggle carries an accessible Show/Hide label that follows state",
  APP.includes("aria-label={pwVisible ? t.hidePassword : t.showPassword}"));
check("toggle exposes aria-pressed",
  APP.includes("aria-pressed={pwVisible}"));
check("pointer taps keep focus in the field while toggling",
  APP.includes("onMouseDown={(e) => e.preventDefault()} onClick={() => setPwVisible((v) => !v)}"));
check("toggle swaps the eye and eye-off glyphs with state",
  APP.includes("{pwVisible ? <GlyphEyeOff size={22} /> : <GlyphEye size={22} />}"));

// Icon family: eye-off is the same navy eye with the family's orange slash.
check("GlyphEyeOff exists beside GlyphEye in the custom glyph family",
  APP.includes("const GlyphEyeOff") && APP.includes('className="g-os" strokeWidth={2.6} d="M4.6 4.6l14.8 14.8"'));

// EN + ES labels.
check("EN labels present", APP.includes('showPassword: "Show password"') && APP.includes('hidePassword: "Hide password"'));
check("ES labels present", APP.includes('showPassword: "Mostrar contraseña"') && APP.includes('hidePassword: "Ocultar contraseña"'));

// Styling: toggle sits inside the field, input text clears it.
check("CSS positions the toggle inside the field",
  CSS.includes(".auth-password-wrap { position:relative; display:block; }") && CSS.includes(".auth-password-toggle { position:absolute;"));
check("CSS pads the input so text never runs under the toggle",
  CSS.includes(".auth-password-wrap input { padding-right:54px; }"));

if (failures > 0) { console.error(`\n${failures} check(s) failed`); process.exit(1); }
console.log("\nAll password-visibility-toggle checks passed.");
