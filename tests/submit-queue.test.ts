import { describe, expect, it } from "vitest";
import { SubmitQueue } from "../src/apply/runner.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("SubmitQueue", () => {
  it("lets one submit through at a time and spaces them out", async () => {
    const q = new SubmitQueue(() => 60, () => false);
    const log: string[] = [];
    let inside = 0;
    let maxInside = 0;
    const submit = async (name: string) => {
      const release = await q.acquire();
      inside++;
      maxInside = Math.max(maxInside, inside);
      log.push(`${name}@${Date.now()}`);
      await sleep(20);
      inside--;
      release!(true);
    };
    const t0 = Date.now();
    await Promise.all([submit("a"), submit("b"), submit("c")]);
    expect(maxInside).toBe(1);
    const times = log.map((l) => Number(l.split("@")[1]) - t0);
    expect(times[1] - times[0]).toBeGreaterThanOrEqual(75); // 20ms submit + 60ms gap
    expect(times[2] - times[1]).toBeGreaterThanOrEqual(75);
  });

  it("does not pause after a release where nothing was sent", async () => {
    const q = new SubmitQueue(() => 500, () => false);
    (await q.acquire())!(false);
    const t = Date.now();
    (await q.acquire())!(true);
    expect(Date.now() - t).toBeLessThan(100);
  });

  it("returns null to waiting workers once the batch is stopped", async () => {
    let stop = false;
    const q = new SubmitQueue(() => 0, () => stop);
    const first = await q.acquire();
    const waiting = q.acquire();
    stop = true;
    first!(true);
    expect(await waiting).toBeNull();
  });
});
