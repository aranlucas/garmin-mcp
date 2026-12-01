import { expect, test } from "vitest";

import { zActivityTypeDto } from "../../src/garmin-api/personal/zod.gen.ts";
import { zClientBodyComp } from "../../src/garmin-api/wellness/zod.gen.ts";

test("generated activity schemas retain Garmin extensions", () => {
  const activity = {
    typeId: 17,
    typeKey: "running",
    vendorField: "preserved",
  };

  expect(zActivityTypeDto.parse(activity)).toEqual(activity);
});

test("generated Wellness fixture schemas retain Garmin extensions", () => {
  const summary = {
    measurementTimeInSeconds: 1_800_000_000,
    weightInGrams: 70_000,
    vendorField: "preserved",
  };

  expect(zClientBodyComp.parse(summary)).toEqual(summary);
});
