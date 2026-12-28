import React, { useEffect, useState } from "react";

/* ---------- tiny router (pathname + pushState) ---------- */

export type Route = "/" | "/dashboard" | "/autopilot" | "/history" | "/alerts" | "/settings" | "/login" | "/signup";
const ROUTES: Route[] = ["/", "/dashboard", "/autopilot", "/history", "/alerts", "/settings", "/login", "/signup"];
const currentRoute = (): Route => (ROUTES as string[]).includes(location.pathname) ? (location.pathname as Route) : "/";

export function navigate(to: Route, opts: { replace?: boolean } = {}) {
  if (location.pathname !== to) history[opts.replace ? "replaceState" : "pushState"](null, "", to);
  window.dispatchEvent(new Event("limitly:navigate"));
  window.scrollTo({ top: 0 });
}

export function useRoute(): Route {
  const [route, setRoute] = useState<Route>(currentRoute);
  useEffect(() => {
    const sync = () => setRoute(currentRoute());
    window.addEventListener("popstate", sync);
    window.addEventListener("limitly:navigate", sync);
    return () => {
      window.removeEventListener("popstate", sync);
      window.removeEventListener("limitly:navigate", sync);
    };
  }, []);
  return route;
}

export function Link({ to, className, children }: { to: Route; className?: string; children: React.ReactNode }) {
  return (
    <a
      href={to}
      className={className}
      onClick={(e) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey) return;
        e.preventDefault();
        navigate(to);
      }}
    >
      {children}
    </a>
  );
}

