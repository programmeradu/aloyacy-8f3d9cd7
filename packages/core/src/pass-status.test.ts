import { describe, expect, it } from "vitest";

import { computePassStatus, parseTxTime, passDurationDays, type PassTx } from "./pass-status";

const DAY = 24 * 60 * 60 * 1000;
const at = (iso: string) => Date.parse(iso);

function tx(over: Partial<PassTx> & { at: string }): PassTx {
  return { type: "EntryValidation", typeName: "Validation", passName: "", ...over };
}

describe("passDurationDays", () => {
  it("reads English period names", () => {
    expect(passDurationDays("Daily Pass")).toBe(1);
    expect(passDurationDays("1 Day")).toBe(1);
    expect(passDurationDays("Weekly 18+")).toBe(7);
    expect(passDurationDays("7 days personalised")).toBe(7);
    expect(passDurationDays("Monthly")).toBe(30);
    expect(passDurationDays("30-day pass")).toBe(30);
    expect(passDurationDays("Annual Student")).toBe(365);
    expect(passDurationDays("Yearly")).toBe(365);
    expect(passDurationDays("2 weeks")).toBe(14);
    expect(passDurationDays("3 months")).toBe(90);
  });
  it("reads Greek period names, with or without accents", () => {
    expect(passDurationDays("Ημερήσιο εισιτήριο")).toBe(1);
    expect(passDurationDays("Εβδομαδιαία κάρτα")).toBe(7);
    expect(passDurationDays("Μηνιαία κάρτα")).toBe(30);
    expect(passDurationDays("Ετήσια φοιτητική")).toBe(365);
    expect(passDurationDays("7 ημέρες")).toBe(7);
    expect(passDurationDays("30 ΗΜΕΡΕΣ")).toBe(30);
  });
  it("returns null for names without a period", () => {
    expect(passDurationDays("")).toBeNull();
    expect(passDurationDays(null)).toBeNull();
    expect(passDurationDays("18+ Standard")).toBeNull();
    expect(passDurationDays("Stored value")).toBeNull();
  });
});

describe("computePassStatus", () => {
  const start = "2026-12-07T08:15:00+02:00";

  it("counts a weekly pass from its activation", () => {
    const txs = [
      tx({ at: "2026-12-09T18:00:00+02:00", passName: "Weekly" }),
      tx({ at: start, type: "ValidationWithActivation", passName: "Weekly" }),
      tx({ at: "2026-12-01T10:00:00+02:00", type: "Topup", passName: "" }),
    ];
    const s = computePassStatus(txs, at("2026-12-10T12:00:00+02:00"));
    expect(s).not.toBeNull();
    expect(s!.name).toBe("Weekly");
    expect(s!.startedAt).toBe(at(start));
    expect(s!.endsAt).toBe(at(start) + 7 * DAY);
    expect(s!.daysLeft).toBe(4);
    expect(s!.state).toBe("active");
    expect(s!.estimated).toBe(false);
  });

  it("is ending at two days or less, and expired after the end", () => {
    const txs = [tx({ at: start, type: "ValidationWithActivation", passName: "Weekly" })];
    expect(computePassStatus(txs, at("2026-12-12T09:00:00+02:00"))!.state).toBe("ending");
    expect(computePassStatus(txs, at("2026-12-12T09:00:00+02:00"))!.daysLeft).toBe(2);
    expect(computePassStatus(txs, at("2026-12-11T08:00:00+02:00"))!.state).toBe("active");
    const gone = computePassStatus(txs, at("2026-12-14T08:16:00+02:00"))!;
    expect(gone.state).toBe("expired");
    expect(gone.daysLeft).toBe(0);
  });

  it("uses the newest activation when there are several", () => {
    const txs = [
      tx({
        at: "2026-11-01T08:00:00+02:00",
        type: "ValidationWithActivation",
        passName: "Monthly",
      }),
      tx({ at: "2026-12-01T08:00:00+02:00", type: "ValidationWithActivation", passName: "Weekly" }),
    ];
    const s = computePassStatus(txs, at("2026-12-03T08:00:00+02:00"))!;
    expect(s.name).toBe("Weekly");
    expect(s.endsAt).toBe(at("2026-12-08T08:00:00+02:00"));
  });

  it("falls back to the stored activation once JCC's window has moved on", () => {
    const stored = {
      passPeriodName: "Annual",
      passStartedAt: at("2026-09-01T07:00:00+03:00"),
      passEndsAt: at("2026-09-01T07:00:00+03:00") + 365 * DAY,
    };
    const txs = [tx({ at: "2026-12-09T08:00:00+02:00", passName: "Annual" })];
    const s = computePassStatus(txs, at("2026-12-10T08:00:00+02:00"), stored)!;
    expect(s.name).toBe("Annual");
    expect(s.startedAt).toBe(stored.passStartedAt);
    expect(s.estimated).toBe(false);
    expect(s.state).toBe("active");
  });

  it("prefers a newer activation over the stored one", () => {
    const stored = {
      passPeriodName: "Weekly",
      passStartedAt: at("2026-11-01T08:00:00+02:00"),
      passEndsAt: at("2026-11-08T08:00:00+02:00"),
    };
    const txs = [
      tx({
        at: "2026-12-05T08:00:00+02:00",
        type: "ValidationWithActivation",
        passName: "Monthly",
      }),
    ];
    const s = computePassStatus(txs, at("2026-12-10T08:00:00+02:00"), stored)!;
    expect(s.name).toBe("Monthly");
    expect(s.daysLeft).toBe(25);
  });

  it("estimates from the oldest use when no activation is in the window", () => {
    const txs = [
      tx({ at: "2026-12-09T08:00:00+02:00", passName: "Weekly" }),
      tx({ at: "2026-12-08T08:00:00+02:00", passName: "Weekly" }),
    ];
    const s = computePassStatus(txs, at("2026-12-10T08:00:00+02:00"))!;
    expect(s.estimated).toBe(true);
    expect(s.startedAt).toBe(at("2026-12-08T08:00:00+02:00"));
  });

  it("returns null when nothing describes a period pass", () => {
    expect(computePassStatus([], Date.now())).toBeNull();
    expect(
      computePassStatus(
        [tx({ at: "2026-12-09T08:00:00+02:00", type: "Topup", passName: "" })],
        Date.now(),
      ),
    ).toBeNull();
    expect(
      computePassStatus(
        [
          tx({
            at: "2026-12-09T08:00:00+02:00",
            type: "ValidationWithActivation",
            passName: "Single",
          }),
        ],
        Date.now(),
      ),
    ).toBeNull();
  });
});

describe("parseTxTime", () => {
  it("reads the shapes JCC and our fixtures use", () => {
    expect(parseTxTime("2026-12-07T08:15:00+02:00")).toBe(Date.UTC(2026, 11, 7, 6, 15));
    expect(parseTxTime("2026-12-07T06:15:00Z")).toBe(Date.UTC(2026, 11, 7, 6, 15));
    // No offset: the Cyprus clock (EET in December, EEST in July).
    expect(parseTxTime("2026-12-07T08:15:00")).toBe(Date.UTC(2026, 11, 7, 6, 15));
    expect(parseTxTime("2026-07-07T08:15:00")).toBe(Date.UTC(2026, 6, 7, 5, 15));
    expect(parseTxTime("Thu 2026-01-01 2:00 AM EET (UTC+02:00)")).toBe(Date.UTC(2026, 0, 1, 0, 0));
    expect(parseTxTime("Thu 2026-01-01 2:30 PM EET (UTC+02:00)")).toBe(
      Date.UTC(2026, 0, 1, 12, 30),
    );
    expect(parseTxTime("07/12/2026 08:15")).toBe(Date.UTC(2026, 11, 7, 6, 15));
    expect(parseTxTime("nonsense")).toBeNaN();
  });
});
