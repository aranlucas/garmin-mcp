/** @jsxImportSource react */
import type { Loaded } from "./host";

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
