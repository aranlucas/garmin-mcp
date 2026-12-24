import { beforeEach } from "vitest";
import { resetAuth, stubFetch } from "./auth-gateway";

const realFetch = globalThis.fetch;

beforeEach(() => {
  resetAuth();
  stubFetch(realFetch);
});
