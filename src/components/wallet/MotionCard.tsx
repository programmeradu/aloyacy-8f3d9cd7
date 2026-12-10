import { useQrSvg } from "@/lib/useQr";
import { normalizeValidUntil, type MotionPass } from "@/lib/motion-pass";
import motionCardBase from "@/assets/motion-card-base.png";
import { useI18n } from "@/lib/i18n";
import { IconScanCard } from "@/components/Icons";

/* ============================================================
 * Motion Card — photoreal printed artwork (generated image) +
 * dynamic overlays for holder name, tier, expiry, and the kiosk QR.
 * Brand colors are hard-coded here on purpose — faithful reproduction
 * of an external brand asset, not app chrome.
 * ============================================================ */
export function MotionCard({
  pass,
  onTap,
  onScan,
}: {
  pass: MotionPass;
  onTap: () => void;
  onScan?: () => void;
}) {
  const { t } = useI18n();
  const hasCard = pass.number.replace(/\D/g, "").length >= 8;
  const qrValue = hasCard ? pass.number.replace(/\D/g, "") : "MOTION-DEMO";
  const qrSvg = useQrSvg(qrValue, { color: "#1a2a6c" });

  const holderName =
    (pass.holder?.trim() || pass.jcc?.displayName?.trim() || "").toUpperCase() ||
    t("wallet.addYourName");
  const tierLabel = (pass.tier?.trim() || t("wallet.tierDefault")).toUpperCase();
  // Stored dates arrive as "24092036", "30/09/27" or a misread year; show
  // DD/MM/YYYY, or nothing at all when there is no valid date.
  const validUntil = normalizeValidUntil(pass.validUntil);

  return (
    <div className="relative group">
      <button
        type="button"
        onClick={onTap}
        className="block w-full text-left"
        aria-label={hasCard ? t("wallet.cardEditAria") : t("wallet.cardAddAria")}
      >
        <article
          className="relative aspect-[1.586/1] w-full overflow-hidden rounded-[20px] ring-1 ring-ink/10 shadow-[0_24px_60px_-28px_rgba(8,28,40,0.4)] transition-transform duration-500 ease-out group-hover:-translate-y-0.5"
          style={{ containerType: "inline-size" }}
        >
          <img
            src={motionCardBase}
            alt=""
            aria-hidden
            className="absolute inset-0 size-full object-cover select-none pointer-events-none"
            draggable={false}
          />

          {/* QR sits inside the printed photo square (top-right). The square's
              border runs x 310–466 / y 71–231 on the 500×320 artwork; the
              printed "Ισχύει Μέχρι/Valid Until:" label ends at x 308, so the
              overlay must start right of 62% or it clips that label. Vertical
              values allow for object-cover cropping the 1.5625 art to 1.586. */}
          <div
            className="absolute bg-white rounded-[1.2cqw]"
            style={{
              top: "22.4%",
              left: "62.6%",
              width: "30.6%",
              height: "49.4%",
              padding: "1.8%",
            }}
            aria-label={t("wallet.qrAria")}
          >
            {qrSvg ? (
              <div
                className="size-full [&_svg]:size-full"
                dangerouslySetInnerHTML={{ __html: qrSvg }}
              />
            ) : (
              <div className="size-full bg-ink/5" />
            )}
          </div>

          {/* Holder name + tier — clean band just under the "BUS CARD" wordmark */}
          <div className="absolute" style={{ top: "37%", left: "5%", right: "45%" }}>
            <p
              className="font-sans font-semibold truncate uppercase"
              style={{
                fontSize: "clamp(9px, 2.9cqw, 15px)",
                color: hasCard ? "#9b1c1c" : "#9b1c1c80",
                letterSpacing: "0.03em",
                lineHeight: 1,
              }}
            >
              {holderName}
            </p>
            <p
              className="mt-[1.4cqw] font-sans font-medium uppercase truncate"
              style={{
                fontSize: "clamp(7px, 2.1cqw, 11px)",
                color: "#1a2a6c",
                letterSpacing: "0.06em",
                lineHeight: 1,
              }}
            >
              {tierLabel}
            </p>
          </div>

          {/* Valid Until — directly under the printed "Ισχύει Μέχρι / Valid Until:" label */}
          {validUntil ? (
            <div
              className="absolute text-center"
              style={{ top: "66.5%", left: "38%", width: "23.6%" }}
            >
              <p
                className="font-mono font-semibold"
                style={{
                  fontSize: "clamp(8px, 2.4cqw, 12px)",
                  color: "#1a2a6c",
                  letterSpacing: "0.04em",
                  lineHeight: 1,
                }}
              >
                {validUntil}
              </p>
            </div>
          ) : null}

          {/* Subtle gloss to sell the plastic */}
          <div
            className="pointer-events-none absolute inset-0"
            style={{
              background:
                "linear-gradient(115deg, rgba(255,255,255,0.18) 0%, rgba(255,255,255,0) 35%, rgba(255,255,255,0) 65%, rgba(255,255,255,0.12) 100%)",
            }}
          />
        </article>
        {!hasCard && (
          <p className="mt-3 text-center text-[13px] text-ink-soft">{t("wallet.tapToSetUp")}</p>
        )}
      </button>
      {onScan && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onScan();
          }}
          aria-label="Scan card with camera"
          className="absolute top-3 right-3 z-10 flex size-10 items-center justify-center rounded-full bg-ink/85 text-limestone ring-1 ring-limestone/20 backdrop-blur-sm shadow-[0_8px_22px_-8px_rgba(8,28,40,0.55)] transition-transform hover:scale-105 active:scale-95"
        >
          <IconScanCard className="size-[18px]" />
        </button>
      )}
    </div>
  );
}
