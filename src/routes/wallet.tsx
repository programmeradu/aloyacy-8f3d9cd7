import { ogImage } from "@/lib/og-url";
import { createFileRoute } from "@tanstack/react-router";
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { useServerFn } from "@tanstack/react-start";
import { toast } from "sonner";
import { RoamPage } from "@/components/roam/RoamPage";
import { FrostButton } from "@/components/roam/FrostButton";
import { Icon } from "@/components/roam/Icon";
import { useRoamI18n } from "@/lib/roam-i18n";
import {
  readPass,
  writePass,
  attachJccLink,
  clearJccLink,
  type MotionPass,
} from "@/lib/motion-pass";
import { jccLogin, jccRefresh, jccSync } from "@/lib/jcc.functions";
import { verifyMotionCard, getMotionCardOptions } from "@/lib/publictransport.functions";
import { computePassStatus, type PassStatus } from "@/lib/pass-status";
import { MotionCard } from "@/components/wallet/MotionCard";
import { JccLogo } from "@/components/wallet/JccLogo";
import { TopupHistory, TransactionList } from "@/components/wallet/History";
import { RenewPasses } from "@/components/wallet/Passes";
import type { SheetMode } from "@/components/wallet/PassSheet";

// Lazy: the editor sheet only mounts when the user taps to edit.
const PassSheet = lazy(() =>
  import("@/components/wallet/PassSheet").then((m) => ({ default: m.PassSheet })),
);
const CardScanSheet = lazy(() =>
  import("@/components/wallet/CardScanSheet").then((m) => ({ default: m.CardScanSheet })),
);

export const Route = createFileRoute("/wallet")({
  head: () => ({
    meta: [
      { title: "Motion Pass · Aloya" },
      {
        name: "description",
        content:
          "Your Cyprus Motion bus card in your pocket. Balance, top-ups, and a scan-ready QR.",
      },
      { property: "og:title", content: "Motion Pass · Aloya" },
      {
        property: "og:description",
        content: "Balance, top-ups, and a scan-ready Motion QR, always with you.",
      },
      { property: "og:url", content: "https://app.aloya.cy/wallet" },
      { property: "og:type", content: "website" },
      { property: "og:image", content: ogImage("/api/public/og/default") },
      { property: "og:image:width", content: "1200" },
      { property: "og:image:height", content: "630" },
      {
        property: "og:image:alt",
        content: "A transit card resting on Cypriot limestone with olive-tree shadow.",
      },
      { name: "twitter:card", content: "summary_large_image" },
      { name: "twitter:image", content: ogImage("/api/public/og/default") },
    ],
    links: [{ rel: "canonical", href: "https://app.aloya.cy/wallet" }],
  }),
  component: WalletRoute,
});

function WalletRoute() {
  const { t, r } = useRoamI18n();
  const [pass, setPass] = useState<MotionPass>(() => readPass());
  const [editing, setEditing] = useState<"none" | SheetMode>("none");
  const [scanning, setScanning] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [checkingPublic, setCheckingPublic] = useState(false);
  // Result of the last public (publictransport.com.cy) check this session.
  // "captcha" since late Nov 2026: the portal wants a captcha we never solve.
  const [publicState, setPublicState] = useState<"ok" | "captcha" | "error" | null>(null);
  // Inline note under the balance after a check the rider asked for failed.
  // A check never fails silently: the stored balance stays and this says why.
  const [checkNote, setCheckNote] = useState<"unreachable" | "syncFailed" | null>(null);

  const loginFn = useServerFn(jccLogin);
  const refreshFn = useServerFn(jccRefresh);
  const syncFn = useServerFn(jccSync);
  const verifyFn = useServerFn(verifyMotionCard);
  const optionsFn = useServerFn(getMotionCardOptions);

  useEffect(() => {
    const sync = () => setPass(readPass());
    window.addEventListener("aloya:motionpass", sync);
    window.addEventListener("storage", sync);
    return () => {
      window.removeEventListener("aloya:motionpass", sync);
      window.removeEventListener("storage", sync);
    };
  }, []);

  const update = (next: MotionPass) => {
    writePass(next);
    setPass(next);
  };

  const hasCard = pass.number.replace(/\D/g, "").length >= 8;
  const linked = !!pass.jcc;

  // ----- JCC sync flow -----
  async function runSync(opts?: { silent?: boolean }) {
    const current = readPass();
    if (!current.jcc || !current.number) return;
    setSyncing(true);
    try {
      let tokens = {
        accessToken: current.jcc.accessToken,
        refreshToken: current.jcc.refreshToken,
        expiresAt: current.jcc.expiresAt,
      };

      // Proactive refresh if token expires within 60s.
      if (tokens.expiresAt - Date.now() < 60_000) {
        const r = await refreshFn({
          data: { accessToken: tokens.accessToken, refreshToken: tokens.refreshToken },
        });
        if (!r.ok) {
          update({ ...current, jcc: { ...current.jcc, expiresAt: 0 } });
          if (!opts?.silent) toast.error(t("wallet.toast.expired"));
          return;
        }
        tokens = r.tokens;
        update({ ...current, jcc: { ...current.jcc, ...tokens } });
      }

      const cardUid = current.number.replace(/\D/g, "");
      let res = await syncFn({
        data: { accessToken: tokens.accessToken, cardUid, period: "Last30" },
      });

      // One reactive refresh on 401.
      if (!res.ok && res.code === "expired") {
        const r = await refreshFn({
          data: { accessToken: tokens.accessToken, refreshToken: tokens.refreshToken },
        });
        if (!r.ok) {
          update({ ...current, jcc: { ...current.jcc, expiresAt: 0 } });
          if (!opts?.silent) toast.error(t("wallet.toast.expired"));
          return;
        }
        tokens = r.tokens;
        update({ ...current, jcc: { ...current.jcc, ...tokens } });
        res = await syncFn({
          data: { accessToken: tokens.accessToken, cardUid, period: "Last30" },
        });
      }

      if (!res.ok) {
        if (!opts?.silent) {
          setCheckNote("syncFailed");
          toast.error(("error" in res && res.error) || t("wallet.toast.syncFailed"));
        }
        return;
      }

      // Re-read: the public check may have written passes while we waited.
      // Never overwrite good data with an empty window: with no transaction
      // carrying a Balance, JCC returns null and the stored balance stays.
      const latest = readPass();
      const base = latest.jcc ? latest : current;
      const status = computePassStatus(res.transactions, Date.now(), base);
      const period = status && !status.estimated ? status : null;
      update({
        ...base,
        jcc: { ...(base.jcc ?? current.jcc), ...tokens },
        ...(res.balanceEur != null
          ? { balanceEur: res.balanceEur, balanceUpdatedAt: res.syncedAt }
          : {}),
        lastSyncAt: res.syncedAt,
        passName: res.passName || base.passName,
        transactions: res.transactions,
        ...(period
          ? {
              passPeriodName: period.name,
              passStartedAt: period.startedAt,
              passEndsAt: period.endsAt,
            }
          : {}),
      });
      setCheckNote(null);
      if (!opts?.silent) toast.success(t("wallet.toast.synced", { n: res.transactions.length }));
    } catch {
      // Network or server-function failure: keep what we have and say so.
      if (!opts?.silent) {
        setCheckNote("syncFailed");
        toast.error(t("wallet.toast.syncFailed"));
      }
    } finally {
      setSyncing(false);
    }
  }

  // Public sync: the unauthenticated publictransport.com.cy endpoints. Runs
  // whenever there's a card number, even without a JCC link. Refreshes the
  // balance (only when JCC isn't linked, JCC is the better source) and the
  // list of eligible passes. A failure never touches stored values.
  async function runPublicSync(o?: { manual?: boolean }) {
    const current = readPass();
    const cardUid = current.number.replace(/\D/g, "");
    if (cardUid.length < 6) {
      if (o?.manual) setCheckNote("unreachable");
      return;
    }
    setCheckingPublic(true);
    if (o?.manual) setCheckNote(null);
    const startedAt = Date.now();
    try {
      const [verify, opts] = await Promise.all([
        verifyFn({ data: { cardNumber: cardUid } }).catch(() => null),
        optionsFn({ data: { cardNumber: cardUid } }).catch(() => null),
      ]);
      // A captcha refusal comes back in a blink; hold the checking state a
      // moment so the press visibly registers before the answer appears.
      if (o?.manual) await holdAtLeast(startedAt, 600);
      const next: MotionPass = { ...readPass() };
      const useBalance = !next.jcc;
      let changed = false;
      if (verify?.ok) {
        if (useBalance) {
          next.balanceEur = verify.balanceEur;
          next.balanceUpdatedAt = verify.syncedAt;
        }
        next.cardType = verify.cardType;
        changed = true;
      }
      if (opts?.ok) {
        next.passes = opts.passes;
        next.passesUpdatedAt = opts.syncedAt;
        // GetCardTopup also returns the balance; use it when VerifyCard failed.
        if (!verify?.ok && useBalance) {
          next.balanceEur = opts.balanceEur;
          next.balanceUpdatedAt = opts.syncedAt;
        }
        changed = true;
      }
      if (changed) {
        update(next);
        setPublicState("ok");
        // Passes came back but the balance did not: still tell the rider.
        if (o?.manual) setCheckNote(verify?.ok || opts?.ok ? null : "unreachable");
        return;
      }
      const captcha =
        (verify && !verify.ok && verify.code === "captcha") ||
        (opts && !opts.ok && opts.code === "captcha");
      setPublicState(captcha ? "captcha" : "error");
      // Every failed manual check (captcha, http, card, network) gets the
      // inline note with a Link button; the stored balance is untouched.
      if (o?.manual) setCheckNote("unreachable");
    } catch {
      setPublicState("error");
      if (o?.manual) setCheckNote("unreachable");
    } finally {
      setCheckingPublic(false);
    }
  }

  // Balance tap and the Check button: JCC when linked, else the public check.
  function checkBalance() {
    if (readPass().jcc) void runSync();
    else void runPublicSync({ manual: true });
  }

  // Auto-sync once on mount.
  // 1) Public (no auth) — always runs if there's a card and it's stale (>5 min).
  // 2) JCC (linked) — pulls transactions if stale (>10 min).
  const autoSyncedRef = useRef(false);
  useEffect(() => {
    if (autoSyncedRef.current) return;
    if (!hasCard) return;
    autoSyncedRef.current = true;
    if (linked) {
      if (Date.now() - pass.lastSyncAt > 10 * 60_000) void runSync({ silent: true });
      // Passes for the renew list only; JCC owns the balance.
      if (Date.now() - (pass.passesUpdatedAt ?? 0) > 60 * 60_000) void runPublicSync();
    } else if (Date.now() - pass.balanceUpdatedAt > 5 * 60_000 || !pass.passes?.length) {
      void runPublicSync();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [linked, hasCard]);

  async function handleLink(email: string, password: string): Promise<string | null> {
    let r: Awaited<ReturnType<typeof loginFn>>;
    try {
      r = await loginFn({ data: { email, password } });
    } catch {
      return t("wallet.toast.syncFailed");
    }
    if (!r.ok) return r.error;
    setCheckNote(null);
    const current = readPass();
    // attachJccLink keeps the card's own balance aside for a later unlink.
    update(
      attachJccLink(
        {
          ...current,
          holder: current.holder || `${r.profile.firstName} ${r.profile.lastName}`.trim(),
        },
        {
          email: r.profile.email,
          displayName: `${r.profile.firstName} ${r.profile.lastName}`.trim() || r.profile.email,
          ...r.tokens,
          linkedAt: Date.now(),
        },
      ),
    );
    // fire-and-forget initial sync
    setTimeout(() => void runSync(), 50);
    return null;
  }

  function handleUnlink() {
    // Back to the card's own balance and stamp (or "Tap to check"), never
    // the JCC figure stamped "just now".
    update(clearJccLink(readPass()));
    setCheckNote(null);
    setPublicState(null);
    toast(t("wallet.unlinkedToast"));
  }

  const ago = (ts: number) => {
    const sec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (sec < 60) return r("pass.justNow");
    const m = Math.floor(sec / 60);
    if (m < 60) return r("pass.minAgo", { n: m });
    const h = Math.floor(m / 60);
    if (h < 24) return r("pass.hAgo", { n: h });
    return r("pass.dAgo", { n: Math.floor(h / 24) });
  };
  const checkedLine = pass.balanceUpdatedAt
    ? r("pass.checked", { when: ago(pass.balanceUpdatedAt) })
    : r("pass.tapCheck");
  const checking = syncing || checkingPublic;
  // One link prompt only: the note under the balance, shown when a check the
  // rider asked for failed or the public check hit its captcha wall.
  const showUnreachable =
    !checking && !linked && (checkNote === "unreachable" || publicState === "captcha");
  const showSyncFailed = !checking && linked && checkNote === "syncFailed";

  const passStatus = useMemo(
    () => computePassStatus(pass.transactions ?? [], Date.now(), pass),
    [pass],
  );
  // An expired pass stays on screen for a month, then drops off.
  const showPassStatus =
    !!passStatus &&
    (passStatus.state !== "expired" || Date.now() - passStatus.endsAt < 30 * 86_400_000);

  return (
    <RoamPage
      title={r("pass.title")}
      right={
        <div className="flex items-center gap-2">
          <FrostButton
            variant="white"
            large
            icon="scan"
            label={r("pass.scan")}
            onClick={() => setScanning(true)}
          />
          <FrostButton
            variant="white"
            large
            icon={hasCard ? "pencil-simple" : "plus"}
            label={hasCard ? r("pass.edit") : r("pass.add")}
            onClick={() => setEditing("card")}
          />
        </div>
      }
    >
      <div className="r-pass flex flex-col gap-4 px-1 pb-6">
        <section className="r-rise">
          <MotionCard pass={pass} onTap={() => setEditing("card")} />
        </section>

        {hasCard ? (
          <>
            <section className="r-card r-card--pad r-rise flex items-start justify-between gap-3">
              <div className="min-w-0">
                <button
                  type="button"
                  className="text-left min-w-0 block"
                  onClick={checkBalance}
                  disabled={checking}
                  aria-busy={checking}
                >
                  <span className="r-lbl block">{r("pass.balance")}</span>
                  <span className="r-num-xl block mt-2">€{pass.balanceEur.toFixed(2)}</span>
                  <span className="r-lbl block mt-2">
                    {checking ? `${r("pass.checking")}…` : checkedLine}
                  </span>
                </button>
                <p className="r-lbl mt-2" role="status" aria-live="polite" data-testid="check-note">
                  {showUnreachable ? (
                    <>
                      <span className="block" style={{ color: "#9c2f14" }}>
                        {r("pass.unreachable")}
                      </span>
                      <button
                        type="button"
                        className="r-pill r-pill--sm r-pill--k mt-2"
                        onClick={() => setEditing("link")}
                      >
                        {r("pass.linkJcc")}
                      </button>
                    </>
                  ) : showSyncFailed ? (
                    <span className="block" style={{ color: "#9c2f14" }}>
                      {r("pass.syncFailedNote")}
                    </span>
                  ) : null}
                </p>
              </div>
              <div className="flex flex-col items-end gap-2 shrink-0">
                <a
                  className="r-pill r-pill--k r-pill--lg"
                  href={TOPUP_URL}
                  target="_blank"
                  rel="noreferrer"
                >
                  <Icon name="arrow-up-right" /> {r("pass.topupOnline")}
                </a>
                <button
                  type="button"
                  className="r-pill r-pill--lg"
                  onClick={checkBalance}
                  disabled={checking}
                  aria-busy={checking}
                  style={checking ? { opacity: 0.7 } : undefined}
                >
                  {checking ? (
                    <>
                      <span
                        aria-hidden
                        className="inline-block size-3.5 animate-spin rounded-full border-2 border-current border-t-transparent"
                      />{" "}
                      {r("pass.checking")}…
                    </>
                  ) : (
                    r("pass.check")
                  )}
                </button>
              </div>
            </section>

            {showPassStatus && passStatus ? <PassStatusCard status={passStatus} /> : null}

            {/* Hidden while the note above already offers the link, so the
                page never shows two JCC prompts at once. */}
            {linked || !showUnreachable ? (
              <section className="r-card r-rise">
                {linked ? (
                  <div className="r-row r-me-row">
                    <JccLogo className="h-9 w-9 shrink-0 rounded-md bg-white" />
                    <div className="flex-1 min-w-0">
                      <p className="r-t3 truncate">{r("pass.jccOn")}</p>
                      <p className="r-lbl truncate">
                        {pass.jcc?.displayName || pass.jcc?.email || pass.passName}
                      </p>
                    </div>
                    <button
                      type="button"
                      className="r-pill r-pill--sm"
                      onClick={() => void runSync()}
                    >
                      {syncing ? r("pass.checking") : r("pass.sync")}
                    </button>
                    <button
                      type="button"
                      className="r-pill r-pill--sm r-pill--o"
                      onClick={handleUnlink}
                    >
                      {r("pass.unlink")}
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    className="r-row r-me-row w-full text-left"
                    onClick={() => setEditing("link")}
                  >
                    <JccLogo className="h-9 w-9 shrink-0 rounded-md bg-white" />
                    <span className="flex-1 min-w-0 text-[16px] font-medium leading-tight">
                      {r("pass.jcc")}
                    </span>
                    <Icon name="caret-right" size={16} style={{ color: "var(--r-mute)" }} />
                  </button>
                )}
              </section>
            ) : null}

            {pass.passes && pass.passes.length > 0 && (
              <div className="r-rise">
                <RenewPasses cardNumber={pass.number} passes={pass.passes} />
              </div>
            )}
          </>
        ) : (
          <section className="r-card r-card--pad r-rise">
            <p className="r-t2">{r("pass.emptyTitle")}</p>
            <p className="r-lbl mt-2">{r("pass.emptySub")}</p>
            <button
              type="button"
              className="r-pill r-pill--k r-pill--lg mt-4"
              onClick={() => setEditing("card")}
            >
              <Icon name="plus" /> {r("pass.add")}
            </button>
          </section>
        )}

        <FareTable />

        {hasCard ? (
          <section className="r-rise r-legacy">
            {linked ? (
              <TransactionList transactions={pass.transactions} />
            ) : (
              <TopupHistory pass={pass} />
            )}
          </section>
        ) : null}
      </div>

      {editing !== "none" && (
        <Suspense fallback={null}>
          <PassSheet
            mode={editing}
            pass={pass}
            onClose={() => setEditing("none")}
            onSave={update}
            onLink={handleLink}
          />
        </Suspense>
      )}

      {scanning && (
        <Suspense fallback={null}>
          <CardScanSheet onClose={() => setScanning(false)} />
        </Suspense>
      )}
    </RoamPage>
  );
}

const TOPUP_URL = "https://www.publictransport.com.cy/topup/page/topup-travel-card";

/** Resolves once at least `ms` has passed since `startedAt`. */
function holdAtLeast(startedAt: number, ms: number): Promise<void> {
  const wait = ms - (Date.now() - startedAt);
  return wait > 0 ? new Promise((res) => setTimeout(res, wait)) : Promise.resolve();
}

// "Thu 17 Dec" / "Πέμ 17 Δεκ" on the Cyprus clock, whatever the phone's zone.
function cyShortDate(ms: number, locale: string): string {
  return new Intl.DateTimeFormat(locale === "el" ? "el-GR" : "en-GB", {
    timeZone: "Asia/Nicosia",
    weekday: "short",
    day: "numeric",
    month: "short",
  })
    .format(new Date(ms))
    .replace(/,/g, "");
}

// The current period pass: name, end date and days left, from the JCC
// activation. Ending (2 days or less) and expired get the warm warning card.
function PassStatusCard({ status }: { status: PassStatus }) {
  const { r, locale } = useRoamI18n();
  const date = cyShortDate(status.endsAt, locale);
  const expired = status.state === "expired";
  const ends = expired
    ? r("pass.ended", { date })
    : r(status.estimated ? "pass.endsAbout" : "pass.ends", { date });
  const left = expired
    ? null
    : status.daysLeft === 1
      ? r("pass.dayLeft")
      : r("pass.daysLeft", { n: status.daysLeft });
  const warn = status.state !== "active";
  return (
    <section
      className={`r-card r-card--pad r-rise flex items-center justify-between gap-3${warn ? " r-warn" : ""}`}
      data-state={status.state}
    >
      <p className="min-w-0 flex items-center gap-2">
        {!expired ? <span className="r-dot" aria-hidden /> : null}
        <span className="min-w-0">
          <span className="r-t3">{status.name}</span>
          <span className="r-lbl">
            {" · "}
            {ends}
            {left ? ` · ${left}` : ""}
          </span>
        </span>
      </p>
      {expired ? (
        <a
          className="r-pill r-pill--k r-pill--sm shrink-0"
          href={TOPUP_URL}
          target="_blank"
          rel="noreferrer"
        >
          <Icon name="arrow-up-right" /> {r("pass.renewNow")}
        </a>
      ) : null}
    </section>
  );
}

// Cyprus Public Transport fares (Motion card vs cash) and the Kapnos airport coach.
function FareTable() {
  const { r } = useRoamI18n();
  const rows: [string, string, string | null][] = [
    [r("pass.single"), "€2.00", "€2.70"],
    [r("pass.night"), "€3.50", "€4.70"],
    [r("pass.week"), "€33.40", null],
    [r("pass.kapnos"), "€10.00", null],
  ];
  return (
    <section className="r-card r-card--pad r-rise">
      <div className="r-fare-grid r-lbl">
        <span>{r("pass.fares")}</span>
        <span className="text-right">{r("pass.motion")}</span>
        <span className="text-right">{r("pass.cash")}</span>
      </div>
      {rows.map(([label, motion, cash], i) => (
        <div key={label} className={`r-fare-grid r-fare-row${i ? " r-fare-row--rule" : ""}`}>
          <span className="min-w-0">{label}</span>
          <span className="text-right tabular-nums">{motion}</span>
          <span className="text-right tabular-nums">{cash ?? ""}</span>
        </div>
      ))}
      <p className="r-lbl mt-3">{r("pass.faresNote")}</p>
    </section>
  );
}
