import { z } from "zod";
import { words } from "./format";

const num = z.number().finite();
const opt = num.nullish().catch(null);
const text = z.string().nullish().catch(null);

const fitRecord = z.looseObject({
  timestamp: opt,
  positionLat: opt,
  positionLong: opt,
  heartRate: opt,
  speed: opt,
  enhancedSpeed: opt,
  altitude: opt,
  enhancedAltitude: opt,
  distance: opt,
});

const lap = z.looseObject({
  messageIndex: opt,
  totalDistance: opt,
  totalTimerTime: opt,
  avgHeartRate: opt,
  maxHeartRate: opt,
  avgSpeed: opt,
  enhancedAvgSpeed: opt,
  totalAscent: opt,
  totalCalories: opt,
});

const strengthSet = z.looseObject({
  index: num,
  setType: z.string().nullable().catch(null),
  durationSeconds: num.nullable().catch(null),
  repetitions: num.nullable().catch(null),
  weightKg: num.nullable().catch(null),
  exercises: z
    .array(z.looseObject({ name: z.string().nullable(), category: z.string().nullable() }))
    .catch([]),
});

const list = <T extends z.ZodType>(item: T) => z.array(item).nullish().catch(null);

// A FIT lap's ordinal stays with it when displayed. Older files can omit messageIndex.
const laps = z
  .array(lap)
  .transform((records) => records.map((record, index) => ({ ...record, number: index + 1 })));

const fit = z.looseObject({
  availability: text,
  messages: z
    .looseObject({
      recordMesgs: list(fitRecord),
      lapMesgs: laps.nullish().catch(null),
      sessionMesgs: list(lap),
    })
    .nullish()
    .catch(null),
  sets: list(strengthSet),
});

const summary = z.looseObject({
  activityName: text,
  activityType: text,
  deviceName: text,
  durationInSeconds: opt,
  distanceInMeters: opt,
  averageHeartRateInBeatsPerMinute: opt,
  maxHeartRateInBeatsPerMinute: opt,
  averageSpeedInMetersPerSecond: opt,
  averagePaceInMinutesPerKilometer: num.positive().nullish().catch(null),
  activeKilocalories: opt,
  totalElevationGainInMeters: opt,
  startTimeInSeconds: opt,
});

export const activityData = z
  .looseObject({
    activityId: z.string(),
    summary: summary.nullable().catch(null),
    fit: fit.nullable().catch(null),
  })
  .nullable();

export type ActivityData = NonNullable<z.infer<typeof activityData>>;

export type FitRecord = z.infer<typeof fitRecord>;

export type Lap = z.infer<typeof laps>[number];

export type StrengthSet = z.infer<typeof strengthSet>;

export function activityTitle(data: ActivityData): string {
  return (
    data.summary?.activityName ??
    (data.summary?.activityType ? words(data.summary.activityType) : `Activity ${data.activityId}`)
  );
}
