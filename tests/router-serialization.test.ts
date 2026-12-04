import { describe, expect, it } from "vitest";
import { makeSerovalPlugin } from "@tanstack/router-core/ssr/client";

describe("server/client route serialization compatibility", () => {
  it("exports the serialization adapter required by TanStack Start", () => {
    expect(typeof makeSerovalPlugin).toBe("function");
    const plugin = makeSerovalPlugin({
      key: "compatibility-test",
      test: (value: unknown): value is Date => value instanceof Date,
      toSerializable: (value: Date) => value.toISOString(),
      fromSerializable: (value: string) => new Date(value),
    });
    expect(plugin.tag).toBe("$TSR/t/compatibility-test");
  });
});