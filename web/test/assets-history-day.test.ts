import { describe, expect, test } from "bun:test";

import { historyDay } from "@/pages/assets/assets-shared";

describe("historyDay", () => {
    test("formats timestamps using local calendar day instead of UTC", () => {
        // Construct instants from local wall time without mutating the shared test process.
        expect(historyDay(new Date(2026, 11, 26, 1, 29).toISOString())).toBe("2026-12-26");
        expect(historyDay(new Date(2026, 0, 1, 0, 5).toISOString())).toBe("2026-01-01");
        expect(historyDay(new Date(2026, 6, 1, 0, 0).toISOString())).toBe("2026-07-01");
        expect(historyDay(new Date(2026, 11, 31, 23, 59).toISOString())).toBe("2026-12-31");
    });

    test("returns 未知日期 for invalid input", () => {
        expect(historyDay("")).toBe("未知日期");
        expect(historyDay("not-a-date")).toBe("未知日期");
    });
});
