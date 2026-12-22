import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { ResilientProvider } from "../src/providers/resilient.js";

describe("recovery after an outage when provider calls outlast the recovery timeout", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("closes on the first slow success under steady traffic, with one probe at a time until then", async () => {
    let down = true;
    let running = 0;
    let maxRunningWhileProbing = 0;
    const provider = new ResilientProvider({
      name: "slow",
      compress: async () => "",
      summarize: () => {
        if (down) return Promise.reject(new Error("503"));
        running++;
        if (provider.circuitState.state !== "closed") {
          maxRunningWhileProbing = Math.max(maxRunningWhileProbing, running);
        }
        return new Promise<string>((resolve) => setTimeout(() => { running--; resolve("ok"); }, 45_000));
      },
    });
    for (let i = 0; i < 3; i++) await provider.summarize("s", "u").catch(() => {});
    down = false;

    let answered = 0;
    for (let elapsed = 0; elapsed < 120_000; elapsed += 5_000) {
      provider.summarize("s", "u").then(() => answered++, () => {});
      await vi.advanceTimersByTimeAsync(5_000);
    }

    expect(provider.circuitState.state).toBe("closed");
    expect(answered).toBeGreaterThan(1);
    expect(maxRunningWhileProbing).toBe(1);
  });
});
