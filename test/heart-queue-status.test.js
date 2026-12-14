import { test } from "node:test";
import assert from "node:assert/strict";
import { mapQueueStatus } from "../src/heart/migrate.js";

test("status antrean lama: Waiting (instant belum mulai) = running", () => {
  assert.equal(mapQueueStatus("Waiting"), "running");
  assert.equal(mapQueueStatus("Waiting Bot"), "running");
  assert.equal(mapQueueStatus("Waiting", "TRUE"), "paused");
  assert.equal(mapQueueStatus("Completed"), "done");
  assert.throws(() => mapQueueStatus("Aneh"));
});
