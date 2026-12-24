/** @jsxImportSource react */
import type { Charts, Loaded } from "./host";

interface StatusProps {
  loaded: Loaded<unknown>;
  what: string;
}

export function Status({ loaded, what }: StatusProps) {
  return loaded.state === "error" ? (
    <p role="alert" className="error">
      {loaded.message}
    </p>
  ) : (
    <p className="muted" aria-live="polite">
      Loading {what}…
    </p>
  );
}

interface ChartsStatusProps {
  charts: Charts;
}

export function ChartsStatus({ charts }: ChartsStatusProps) {
  return charts === "ready" ? null : (
    <p className="muted" aria-live="polite">
      {charts === "loading" ? "Loading charts…" : "Charts are unavailable right now."}
    </p>
  );
}
