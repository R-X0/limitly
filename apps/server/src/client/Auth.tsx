import React, { useState } from "react";
import { IconArrowRight, Logo } from "./icons.js";
import { api } from "./api.js";
import type { AuthUser } from "./api.js";
import { Link } from "./router.js";

const COPY = {
  signup: {
    title: "Create your account",
    sub: "Free, no card. Next you'll connect Claude.",
    submit: "Create account",
    busy: "Creating account…",
    passwordHint: "At least 8 characters",
    switchText: "Already have an account?",
    switchTo: "/login" as const,
    switchLabel: "Log in",
  },
  login: {
    title: "Welcome back",
    sub: "Log in to your Limitly dashboard.",
    submit: "Log in",
    busy: "Logging in…",
    passwordHint: "",
    switchText: "New to Limitly?",
    switchTo: "/signup" as const,
    switchLabel: "Create an account",
  },
};

/** One-screen email + password form for /signup and /login. */
export function AuthPage({ mode, onAuthed }: { mode: "signup" | "login"; onAuthed: (user: AuthUser) => void }) {
  const t = COPY[mode];
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setError(null);
    if (mode === "signup" && password.length < 8) {
      setError("Password must be at least 8 characters.");
      return;
    }
    setBusy(true);
    try {
      const res = mode === "signup" ? await api.signup(email, password) : await api.login(email, password);
      if (mode === "signup") (window as any).__funnel?.("signup_complete");
      onAuthed(res.user);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };

  return (
    <div className="auth">
      <div className="hero-bg" aria-hidden="true" />
      <a className="brand auth-brand" href="/">
        <Logo /> Limitly
      </a>
      <form className="auth-card" onSubmit={submit} noValidate>
        <div className="auth-head">
          <h1>{t.title}</h1>
          <p className="muted">{t.sub}</p>
        </div>
        <label className="auth-field">
          <span>Email</span>
          <input
            className="text-input"
            type="email"
            name="email"
            autoComplete="email"
            placeholder="you@example.com"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            autoFocus
            required
          />
        </label>
        <label className="auth-field">
          <span>
            Password {t.passwordHint && <em className="auth-hint">{t.passwordHint}</em>}
          </span>
          <input
            className="text-input"
            type="password"
            name="password"
            autoComplete={mode === "signup" ? "new-password" : "current-password"}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            minLength={mode === "signup" ? 8 : undefined}
            required
          />
        </label>
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <button className="btn btn-primary btn-lg btn-block" type="submit" disabled={busy || !email.trim() || !password}>
          {busy ? t.busy : t.submit}
          {!busy && <IconArrowRight size={17} />}
        </button>
        <p className="auth-switch">
          {t.switchText} <Link to={t.switchTo}>{t.switchLabel}</Link>
        </p>
      </form>
    </div>
  );
}
