import { z } from "zod";
import { GarminError } from "./garmin-error";

// Shallow on purpose: JSON.parse output is already JSON, and walking large sample arrays is slow.
const storedRecord = z.record(z.string(), z.unknown());

export type StoredRecord = z.infer<typeof storedRecord>;

/** Any JSON value inside a stored record; narrow it before use. */
export type StoredValue = StoredRecord[string];

export function storedJson(text: string) {
  return storedRecord.parse(JSON.parse(text));
}

export function toolResult<Output extends Record<string, unknown>>(output: Output) {
  return {
    structuredContent: output,
    content: [{ type: "text" as const, text: JSON.stringify(output) }],
  };
}

/** Fixed, actionable messages only; never upstream bodies or validation issues. */
export function toolError(text: string) {
  return { isError: true, content: [{ type: "text" as const, text }] };
}

const KEEP_CONNECTED = "Stored data is unaffected; do not disconnect Garmin.";

/** `status` is a GarminError status, or undefined for a failure that did not come from Garmin. */
function readFailure(status: number | undefined): string {
  if (status === 403 || status === 412) {
    return "Garmin sharing permission for this data is not granted. Allow it in Garmin Connect, or reconnect Garmin in Auth to grant it.";
  }

  if (status === 401) {
    return "Garmin access expired or was revoked. Retry once; if it keeps failing, reconnect Garmin in Auth.";
  }

  if (status === 429) {
    return `Garmin's rate limit was reached while checking sharing permissions. Wait a few minutes and retry. ${KEEP_CONNECTED}`;
  }

  if (status === 499) {
    return "The request was cancelled.";
  }

  if (status === undefined) {
    return `Stored Garmin data could not be read right now. Retry shortly. ${KEEP_CONNECTED}`;
  }

  return `Garmin could not be reached to confirm sharing permissions. Retry shortly. ${KEEP_CONNECTED}`;
}

/** One fixed sentence per failure class of a stored-data read. Never includes upstream text. */
export function readError<Thrown>(error: Thrown) {
  return toolError(readFailure(error instanceof GarminError ? error.status : undefined));
}

/** Annotations of every tool that only reads Garmin data. */
export const readOnly = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
};
