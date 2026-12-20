// Error boundaries (2026-10-16, contract white-screen fix).
//
// Production had NO error boundary anywhere: main.tsx rendered <App /> bare,
// so any uncaught render/effect error unmounted the whole React root and the
// user got a blank white page (first seen opening an uploaded-PDF contract —
// see DocumentPdfPages). Two nets now:
//  - ScreenErrorBoundary wraps the signed-in app's screen render. A failing
//    screen is swapped for a styled fallback whose recovery button returns
//    the user Home and clears the failed screen state.
//  - RootErrorBoundary wraps <App /> in main.tsx as the last resort for
//    errors outside the signed-in shell (auth, public link screens); its
//    recovery is a full reload.
// The fallback headline stays generic in the app's two languages; since
// 2026-10-17 the caught error (name, message, top of the component stack)
// rides along behind a collapsed "Technical details" disclosure — a phone
// crash can be screenshotted with its real cause instead of staying a
// mystery (contract crash hunt, Danny 2026-10-17).
import { Component, Fragment, useEffect, useState, type ReactNode } from "react";

export type BoundaryLang = "en" | "es";

const STRINGS: Record<BoundaryLang, { title: string; body: string; home: string; reload: string; details: string }> = {
  en: {
    title: "Something went wrong",
    body: "This screen couldn't load. Your data is safe — head back home and try again.",
    home: "Back to home",
    reload: "Reload the app",
    details: "Technical details",
  },
  es: {
    title: "Algo salió mal",
    body: "Esta pantalla no pudo cargarse. Tus datos están a salvo — vuelve al inicio e inténtalo de nuevo.",
    home: "Volver al inicio",
    reload: "Recargar la app",
    details: "Detalles técnicos",
  },
};

function errorDetail(error: unknown, info?: { componentStack?: string | null }): string {
  const err = error instanceof Error ? error : null;
  const head = err ? `${err.name}: ${err.message}` : String(error);
  const stack = (info?.componentStack ?? "").split("\n").map((l) => l.trim()).filter(Boolean).slice(0, 8).join("\n");
  return stack ? `${head}\n${stack}` : head;
}

function BoundaryFallback({ lang, actionLabel, onAction, detail }: { lang: BoundaryLang; actionLabel: string; onAction: () => void; detail?: string | null }) {
  const t = STRINGS[lang];
  return (
    <section className="page error-boundary-page">
      <div className="error-boundary-panel" role="alert">
        <span className="error-boundary-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M12 9v4" />
            <path d="M12 17h.01" />
            <path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z" />
          </svg>
        </span>
        <h1>{t.title}</h1>
        <p>{t.body}</p>
        <button type="button" className="primary-button" onClick={onAction}>
          {actionLabel}
        </button>
        {detail ? (
          <details className="error-boundary-details">
            <summary>{t.details}</summary>
            <pre>{detail}</pre>
          </details>
        ) : null}
      </div>
    </section>
  );
}

type ScreenBoundaryProps = {
  lang: BoundaryLang;
  // Recovery navigation (returns the user Home). Called after the boundary
  // clears its own error state, so the failed screen unmounts clean.
  onHome: () => void;
  // When this changes while the fallback is showing (e.g. the bottom nav
  // navigated elsewhere), the boundary clears the error and renders the new
  // screen instead of stranding the user on the fallback.
  resetKey?: string;
  children: ReactNode;
};

export class ScreenErrorBoundary extends Component<ScreenBoundaryProps, { hasError: boolean; detail: string | null }> {
  override state = { hasError: false, detail: null as string | null };

  static getDerivedStateFromError(): { hasError: boolean } {
    return { hasError: true };
  }

  override componentDidCatch(error: unknown, info?: { componentStack?: string | null }) {
    console.error("Screen render failed:", error);
    this.setState({ detail: errorDetail(error, info) });
  }

  override componentDidUpdate(prevProps: ScreenBoundaryProps) {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false });
    }
  }

  recover = () => {
    this.setState({ hasError: false, detail: null });
    this.props.onHome();
  };

  override render() {
    if (!this.state.hasError) return this.props.children;
    return (
      <BoundaryFallback
        lang={this.props.lang}
        actionLabel={STRINGS[this.props.lang].home}
        onAction={this.recover}
        detail={this.state.detail}
      />
    );
  }
}

// ---------------------------------------------------------------------------
// R-01 (2026-12-20): per-tab boundary + query-state helpers for the admin
// panel. Production showed a COMPLETELY BLANK admin screen and an analytics
// tab stuck on "Loading analytics…" forever: a tab render throw had no
// boundary below the whole-screen one, and query gates treated "pending"
// and "error" as the same invisible state. These pieces make both failure
// modes visible and recoverable without taking down the panel chrome:
//  - TabErrorBoundary wraps ONE tab's content; its fallback offers Retry
//    (remounts the tab) and never touches the tab bar around it. A resetKey
//    change (switching tabs) clears a stranded fallback.
//  - QueryLoadError is the shared error/slow state for query-gated tabs.
//  - useSlowPending flips true when a query stays pending past a threshold
//    (~15 s), so a spinner can be replaced by a "still loading" state with
//    a Retry instead of spinning forever.
export const SLOW_QUERY_MS = 15_000;

export const QUERY_STATE_STRINGS: Record<BoundaryLang, { loadError: string; loadErrorBody: string; retry: string; slow: string; slowBody: string }> = {
  en: {
    loadError: "Couldn't load this section",
    loadErrorBody: "Something went wrong loading this data. Your data is safe — try again.",
    retry: "Retry",
    slow: "Still loading…",
    slowBody: "This is taking longer than usual. Check your connection, or retry.",
  },
  es: {
    loadError: "No se pudo cargar esta sección",
    loadErrorBody: "Algo salió mal al cargar estos datos. Tus datos están a salvo — inténtalo de nuevo.",
    retry: "Reintentar",
    slow: "Sigue cargando…",
    slowBody: "Esto está tardando más de lo normal. Revisa tu conexión o reinténtalo.",
  },
};

export function QueryLoadError({ lang, onRetry, slow = false, detail }: { lang: BoundaryLang; onRetry: () => void; slow?: boolean; detail?: string }) {
  const t = QUERY_STATE_STRINGS[lang];
  return (
    <div className="market-empty" role="alert">
      <h2>{slow ? t.slow : t.loadError}</h2>
      <p>{slow ? t.slowBody : t.loadErrorBody}</p>
      {detail ? <p>{detail}</p> : null}
      <button type="button" className="primary-button" onClick={onRetry}>
        {t.retry}
      </button>
    </div>
  );
}

/** True once `pending` has been continuously true for `thresholdMs`. */
export function useSlowPending(pending: boolean, thresholdMs: number = SLOW_QUERY_MS): boolean {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!pending) {
      setSlow(false);
      return;
    }
    const timer = setTimeout(() => setSlow(true), thresholdMs);
    return () => clearTimeout(timer);
  }, [pending, thresholdMs]);
  return slow;
}

type TabBoundaryProps = {
  lang: BoundaryLang;
  // Switching tabs changes resetKey, which clears a stranded fallback so
  // the newly selected tab renders instead of the previous tab's error.
  resetKey?: string;
  children: ReactNode;
};

export class TabErrorBoundary extends Component<TabBoundaryProps, { hasError: boolean; detail: string | null; attempt: number }> {
  override state = { hasError: false, detail: null as string | null, attempt: 0 };

  static getDerivedStateFromError(): { hasError: boolean } {
    return { hasError: true };
  }

  override componentDidCatch(error: unknown, info?: { componentStack?: string | null }) {
    console.error("Admin tab render failed:", error);
    this.setState({ detail: errorDetail(error, info) });
  }

  override componentDidUpdate(prevProps: TabBoundaryProps) {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false, detail: null });
    }
  }

  retry = () => {
    // Bumping `attempt` remounts the tab content (fresh queries/render)
    // instead of just re-rendering the same throwing tree.
    this.setState((s) => ({ hasError: false, detail: null, attempt: s.attempt + 1 }));
  };

  override render() {
    if (!this.state.hasError) return <Fragment key={this.state.attempt}>{this.props.children}</Fragment>;
    const t = QUERY_STATE_STRINGS[this.props.lang];
    const base = STRINGS[this.props.lang];
    return (
      <div className="market-empty" role="alert">
        <h2>{base.title}</h2>
        <p>{base.body}</p>
        <button type="button" className="primary-button" onClick={this.retry}>
          {t.retry}
        </button>
        {this.state.detail ? (
          <details className="error-boundary-details">
            <summary>{base.details}</summary>
            <pre>{this.state.detail}</pre>
          </details>
        ) : null}
      </div>
    );
  }
}

function detectLang(): BoundaryLang {
  try {
    const saved = window.localStorage.getItem("crewkat-lang");
    if (saved === "es" || saved === "en") return saved;
  } catch {
    /* storage unavailable */
  }
  return typeof navigator !== "undefined" && (navigator.language ?? "").toLowerCase().startsWith("es") ? "es" : "en";
}

export class RootErrorBoundary extends Component<{ children: ReactNode }, { hasError: boolean; lang: BoundaryLang; detail: string | null }> {
  override state = { hasError: false, lang: detectLang(), detail: null as string | null };

  static getDerivedStateFromError(): { hasError: boolean } {
    return { hasError: true };
  }

  override componentDidCatch(error: unknown, info?: { componentStack?: string | null }) {
    console.error("App render failed:", error);
    this.setState({ detail: errorDetail(error, info) });
  }

  reload = () => {
    window.location.reload();
  };

  override render() {
    if (!this.state.hasError) return this.props.children;
    return (
      <BoundaryFallback
        lang={this.state.lang}
        actionLabel={STRINGS[this.state.lang].reload}
        onAction={this.reload}
        detail={this.state.detail}
      />
    );
  }
}
