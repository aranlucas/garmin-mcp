import type { SummaryType } from "./push/schemas";
import type { StoredRecord, StoredValue } from "./tool-result";

type StoredSeries = { type: SummaryType; field: string };

/** All-day and sleep series, keyed by seconds from their record's start time. */
const daySeries = {
  heartRate: { type: "dailies", field: "timeOffsetHeartRateSamples" },
  stress: { type: "stressDetails", field: "timeOffsetStressLevelValues" },
  bodyBattery: { type: "stressDetails", field: "timeOffsetBodyBatteryValues" },
  respiration: { type: "allDayRespiration", field: "timeOffsetEpochToBreaths" },
  spo2: { type: "pulseox", field: "timeOffsetSpo2Values" },
  sleepSpo2: { type: "sleeps", field: "timeOffsetSleepSpo2" },
  sleepRespiration: { type: "sleeps", field: "timeOffsetSleepRespiration" },
  hrv: { type: "hrv", field: "hrvValues" },
  healthSnapshot: { type: "healthSnapshot", field: "epochSummaries" },
} as const satisfies Record<string, StoredSeries>;

type DayMetric = keyof typeof daySeries;

const dayMetricByField = new Map<string, string>(
  Object.entries(daySeries).map(([metric, { field }]) => [field, metric]),
);

export function isDayMetric(metric: string): metric is DayMetric {
  return Object.hasOwn(daySeries, metric);
}

export function dayMetric(metric: DayMetric) {
  return daySeries[metric];
}

/** FIT and Garmin JSON names for the same measurement in the same unit; other fields keep theirs. */
const activityFields = new Map([
  ["speed", ["enhancedSpeed", "speed", "speedMetersPerSecond"]],
  ["elevation", ["enhancedAltitude", "altitude", "elevationInMeters"]],
  ["distance", ["distance", "totalDistanceInMeters"]],
  ["power", ["power", "powerInWatts"]],
  ["temperature", ["temperature", "airTemperatureCelcius"]],
]);

const position = new Set(["positionLat", "positionLong", "latitudeInDegree", "longitudeInDegree"]);

const clocks = new Set(["timestamp", "startTimeInSeconds"]);

const activityMetricByField = new Map(
  [...activityFields].flatMap(([metric, fields]) =>
    fields.map((field) => [field, metric] as const),
  ),
);

/** FIT groups recorded per second, per beat or per sensor batch. Other known groups are not series. */
const messageSeries: ReadonlySet<string> = new Set([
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

/** Beyond this, a group the FIT profile does not name is a recorded series, not a few settings. */
const UNKNOWN_GROUP_LIMIT = 200;

/** Whether an activity's `fit.messages` group is read through get_garmin_samples, not overviews. */
export function isMessageSeries(name: string, messages: readonly StoredRecord[]) {
  return messageSeries.has(name) || (/^\d+$/.test(name) && messages.length > UNKNOWN_GROUP_LIMIT);
}

export function isRecord(value: StoredValue): value is StoredRecord {
  return value instanceof Object && !Array.isArray(value);
}

export function records(value: StoredValue): StoredRecord[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

function activityMetrics(samples: readonly StoredRecord[]) {
  const fields = new Set(samples.flatMap((sample) => Object.keys(sample)));

  return [...fields].flatMap((field) =>
    clocks.has(field)
      ? []
      : [position.has(field) ? "position" : (activityMetricByField.get(field) ?? field)],
  );
}

/** The metrics get_garmin_samples can read from one stored field; empty for ordinary fields. */
function seriesMetrics(field: string, value: StoredValue): string[] {
  const metric = dayMetricByField.get(field);

  if (metric) {
    return isRecord(value) && Object.keys(value).length > 0 ? [metric] : [];
  }

  const items = records(value);

  if (field === "recordMesgs" || field === "samples") {
    return activityMetrics(items);
  }

  return items.length > 0 && isMessageSeries(field, items) ? [field] : [];
}

/** A stored record without its sample series, plus the names of the series it holds. */
export function overview(record: StoredRecord): StoredRecord {
  const available = new Set<string>();

  const stripValue = (value: StoredValue): StoredValue => {
    if (Array.isArray(value)) {
      return value.map((item) => stripValue(item));
    }

    return isRecord(value) ? stripRecord(value) : value;
  };

  const stripRecord = (value: StoredRecord): StoredRecord =>
    Object.fromEntries(
      Object.entries(value).flatMap(([key, item]) => {
        const metrics = seriesMetrics(key, item);

        for (const metric of metrics) {
          available.add(metric);
        }

        return metrics.length > 0 ? [] : [[key, stripValue(item)] as const];
      }),
    );

  const stripped = stripRecord(record);

  return available.size > 0
    ? { ...stripped, samplesAvailable: [...available].toSorted() }
    : stripped;
}

/** Seconds from the start of the series, and the recorded reading. */
export type SamplePoint = readonly [number, StoredValue];

const SEMICIRCLE_TO_DEGREES = 180 / 2 ** 31;

function degrees(value: StoredValue) {
  return Number((Number(value) * SEMICIRCLE_TO_DEGREES).toFixed(6));
}

function reading(sample: StoredRecord, metric: string): StoredValue {
  if (metric === "position") {
    if (Number.isFinite(sample.positionLat) && Number.isFinite(sample.positionLong)) {
      return [degrees(sample.positionLat), degrees(sample.positionLong)];
    }

    return Number.isFinite(sample.latitudeInDegree) && Number.isFinite(sample.longitudeInDegree)
      ? [sample.latitudeInDegree, sample.longitudeInDegree]
      : null;
  }

  const fields = activityFields.get(metric) ?? [metric];

  return fields.map((field) => sample[field] ?? null).find((value) => value !== null) ?? null;
}

function time(sample: StoredRecord) {
  return Number(sample.timestamp ?? sample.startTimeInSeconds);
}

/** One metric's readings across an activity's samples, timed from the first sample. */
export function activityPoints(samples: readonly StoredRecord[], metric: string): SamplePoint[] {
  if (clocks.has(metric)) {
    return [];
  }

  const start = time(samples.find((sample) => Number.isFinite(time(sample))) ?? {});

  return samples.flatMap((sample) => {
    const value = reading(sample, metric);
    const offset = time(sample) - start;

    return value !== null && Number.isFinite(offset) ? [[offset, value] as const] : [];
  });
}

export function offsetPoints(value: StoredValue): SamplePoint[] {
  return isRecord(value)
    ? Object.entries(value)
        .map(([offset, item]) => [Number(offset), item] as const)
        .toSorted(([a], [b]) => a - b)
    : [];
}

/** Evenly spaced recorded readings, always including the first and last; nothing is averaged. */
export function thin<Point>(points: readonly Point[], limit: number): Point[] {
  if (points.length <= limit) {
    return [...points];
  }

  const step = (points.length - 1) / (limit - 1);

  return Array.from({ length: limit }, (_, i) => points.slice(Math.round(i * step))[0]).flatMap(
    (point) => (point === undefined ? [] : [point]),
  );
}

/** Appended to the overview tools' descriptions. */
export const SAMPLES_ELSEWHERE =
  " Sample series are left out; samplesAvailable names the ones recorded. Read them with get_garmin_samples, directly or in parallel.";
