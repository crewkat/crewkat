// Office show/hide password toggle (Danny, Dec 16 2026) — the Office port
// of the phone app's auth-screen toggle (see
// password-visibility-toggle.behavior.test.ts).
//
// Office is a separate React app with exactly TWO password inputs, both
// now rendered through the shared office/components/PasswordField:
// the Office sign-in password (current-password) and the admin
// "create team member" password in Team (new-password). The component
// mirrors the phone pattern in Office's idiom: masked by default, a real
// type="button" eye toggle inside the field (never submits), typed value
// untouched by toggling, focus kept in the field (mousedown
// preventDefault), aria-label Show/Hide password follows state (Office's
// UI is English-only, so no ES labels exist to pin), stroke-style inline
// SVG icons matching Office's icon idiom, autoComplete unchanged.
// The committed dist bundle must carry the toggle too — Office ships as
// a prebuilt bundle, so the dist assets are pinned here as well.
//
// Static pins. Run from app/:  bun office-password-visibility-toggle.behavior.test.ts
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

let failures = 0;
function check(name: string, cond: boolean, detail = "") {
  if (cond) console.log(`  ok - ${name}`);
  else { failures++; console.error(`FAIL - ${name}${detail ? ` :: ${detail}` : ""}`); }
}

const FIELD = await readFile("office/src/components/PasswordField.tsx", "utf8");
const APP = await readFile("office/src/App.tsx", "utf8");
const TEAM = await readFile("office/src/views/Team.tsx", "utf8");
const CSS = await readFile("office/src/office.css", "utf8");

// The shared component: visibility-driven input type, masked by default.
check("password input type is driven by the visibility state",
  FIELD.includes('type={visible ? "text" : "password"}'));
check("visibility defaults to masked",
  FIELD.includes("const [visible, setVisible] = useState(false);"));
check("typed value is the same controlled state across toggles",
  FIELD.includes("value={value}") && FIELD.includes("onChange={(e) => onChange(e.target.value)}"));
check("autoComplete is passed through from the caller",
  FIELD.includes("autoComplete={autoComplete}"));

// The toggle button itself.
check("toggle is a real button that never submits the form",
  FIELD.includes('<button') && FIELD.includes('type="button"') && FIELD.includes('className="password-toggle"'));
check("toggle carries an accessible Show/Hide label that follows state",
  FIELD.includes('aria-label={visible ? "Hide password" : "Show password"}'));
check("toggle exposes aria-pressed",
  FIELD.includes("aria-pressed={visible}"));
check("pointer taps keep focus in the field while toggling",
  FIELD.includes("onMouseDown={(e) => e.preventDefault()}") && FIELD.includes("onClick={() => setVisible((v) => !v)}"));
check("toggle swaps the eye and eye-off icons with state",
  FIELD.includes("{visible ? <EyeOffIcon /> : <EyeIcon />}"));

// Both Office password fields route through the component.
check("Office sign-in uses PasswordField with current-password",
  APP.includes('import { PasswordField } from "./components/PasswordField";') &&
  APP.includes('<PasswordField autoComplete="current-password" value={password} onChange={setPassword} required placeholder="Your password" />'));
check("Team create-staff uses PasswordField with new-password",
  TEAM.includes('import { PasswordField } from "../components/PasswordField";') &&
  TEAM.includes('<PasswordField value={password} onChange={setPassword} required minLength={10} placeholder="At least 10 characters" autoComplete="new-password" />'));
check("no bare always-masked password input remains in Office",
  !APP.includes('type="password"') && !TEAM.includes('type="password"'));

// Styling: toggle sits inside the field, input text clears it.
check("CSS positions the toggle inside the field",
  CSS.includes(".password-field { position: relative; display: block; }") && CSS.includes(".password-toggle {") && CSS.includes("position: absolute;"));
check("CSS pads the input so text never runs under the toggle",
  CSS.includes(".password-field input { padding-right: 42px; }"));

// The committed prebuilt bundle carries the toggle.
const distAssets = await readdir("office/dist/assets");
const jsFiles = distAssets.filter((f) => f.endsWith(".js"));
let distJs = "";
for (const f of jsFiles) distJs += await readFile(join("office/dist/assets", f), "utf8");
check("dist bundle contains the Show/Hide password labels",
  distJs.includes("Show password") && distJs.includes("Hide password"));
const cssFiles = distAssets.filter((f) => f.endsWith(".css"));
let distCss = "";
for (const f of cssFiles) distCss += await readFile(join("office/dist/assets", f), "utf8");
check("dist bundle contains the toggle CSS",
  distCss.includes("password-toggle") && distCss.includes("password-field"));

if (failures > 0) { console.error(`\n${failures} check(s) failed`); process.exit(1); }
console.log("\nAll office-password-visibility-toggle checks passed.");
