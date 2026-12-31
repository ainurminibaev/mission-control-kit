import assert from "node:assert/strict";
import test from "node:test";
import { HOST_RETRY_MAX_MS, HOST_RETRY_MIN_MS, HostGate, isHostUnavailable } from "./host-gate.ts";

test("an offline machine is probed with growing pauses, never more often than the cap allows", () => {
  let now = 0;
  const gate = new HostGate(() => now);
  let probes = 0;
  for (; now < 10 * 60_000; now += 1_500) {
    if (gate.paused) continue;
    probes += 1;
    gate.fail();
  }
  assert.ok(probes <= 10 * 60_000 / HOST_RETRY_MAX_MS + 4, `${probes} probes in 10 minutes`);
  assert.ok(probes >= 15, "it must keep looking for the machine");
});

test("the machine is noticed within the cap after it wakes up, and work resumes at once", () => {
  let now = 0;
  const gate = new HostGate(() => now);
  assert.equal(gate.fail(), true, "the first failure is reported");
  for (let i = 0; i < 20; i += 1) assert.equal(gate.fail(), false, "repeats stay quiet");
  assert.equal(gate.paused, true);
  now += HOST_RETRY_MAX_MS;
  assert.equal(gate.paused, false);
  assert.equal(gate.down, true, "a probe comes before the full refresh");
  gate.reset();
  assert.equal(gate.down, false);
  gate.fail();
  now += HOST_RETRY_MIN_MS;
  assert.equal(gate.paused, false, "after a success the pause starts from the minimum again");
});

test("only an unreachable machine pauses the work", () => {
  assert.equal(isHostUnavailable(new Error("HTTP 502: Host is not connected")), true);
  assert.equal(isHostUnavailable(new Error("HTTP 504: Timed out waiting for command result")), true);
  assert.equal(isHostUnavailable(new Error("ENOENT: no such file or directory")), false);
});
