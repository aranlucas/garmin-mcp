import { z } from "zod";
import type { StoredRecord } from "./tool-result";

/** Off by default: only the text copy is trimmed, so views always receive complete structured data. */
export const includeSamples = z
  .boolean()
  .default(false)
  .describe(
    'Include raw sample series in the text result. By default each is replaced with {"omitted": count}.',
  );

export const SAMPLES_NOTE =
  ' Raw sample series appear in the text result as {"omitted": count}, meaning recorded but not shown; pass includeSamples: true to read them.';

/** Named series only. Large but unrecognized fields stay, because they may be measurements. */
const sampleSeries: ReadonlySet<string> = new Set([
  // Health and activity detail samples in docs/garmin-wellness-openapi.json.
  "samples",
  "timeOffsetHeartRateSamples",
  "timeOffsetStressLevelValues",
  "timeOffsetBodyBatteryValues",
  "timeOffsetSleepSpo2",
  "timeOffsetSleepRespiration",
  "timeOffsetEpochToBreaths",
  "timeOffsetSpo2Values",
  "hrvValues",
  "epochSummaries",
  // FIT messages recorded per second, per beat or per sensor batch.
  "recordMesgs",
  "hrMesgs",
  "hrvMesgs",
  "beatIntervalsMesgs",
  "rawBbiMesgs",
  "respirationRateMesgs",
  "stressLevelMesgs",
  "monitoringHrDataMesgs",
  "tankUpdateMesgs",
  "gpsMetadataMesgs",
  "nmeaSentenceMesgs",
  "obdiiDataMesgs",
  "aviationAttitudeMesgs",
  "accelerometerDataMesgs",
  "gyroscopeDataMesgs",
  "magnetometerDataMesgs",
  "barometerDataMesgs",
  "hsaAccelerometerDataMesgs",
  "hsaGyroscopeDataMesgs",
  "hsaHeartRateDataMesgs",
  "hsaRespirationDataMesgs",
  "hsaStressDataMesgs",
  "hsaStepDataMesgs",
  "hsaBodyBatteryDataMesgs",
  "hsaWristTemperatureDataMesgs",
]);

/** JSON text with each non-empty sample series replaced by its length. */
export function textWithoutSamples(output: StoredRecord): string {
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- JSON.stringify calls this with arbitrary stored values.
  return JSON.stringify(output, (key, value: unknown) => {
    if (!sampleSeries.has(key) || !(value instanceof Object)) {
      return value;
    }

    const count = Object.keys(value).length;

    return count > 0 ? { omitted: count } : value;
  });
}
