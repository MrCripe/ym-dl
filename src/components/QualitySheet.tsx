import { useCallback, useEffect, useState } from "react";
import { api, type LibraryTrack, type QualityReport } from "../lib/api";
import { useApp } from "../lib/store";
import { useT } from "../lib/i18n";
import { Badge, Button, Icon, IconButton, Modal } from "./ui";

/**
 * What the analyzer measured on one file.
 *
 * The numbers come from the audio, not from the header: the verdict says whether
 * the file is what its tags claim. A file that is still being measured shows the
 * spinner instead of a made-up zero, and a file that cannot be decoded at all
 * shows the reason rather than an empty table.
 */
export default function QualitySheet({
  track,
  onClose,
}: {
  track: LibraryTrack;
  onClose: () => void;
}) {
  const t = useT();
  const toast = useApp((state) => state.toast);
  const [report, setReport] = useState<QualityReport | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const measure = useCallback(
    async (refresh: boolean) => {
      setBusy(true);
      setError("");
      try {
        setReport(await api.libraryQuality(track.id, refresh));
      } catch (failure) {
        const message = String((failure as Error).message);
        setError(message);
        toast(message, "error");
      } finally {
        setBusy(false);
      }
    },
    [track.id, toast],
  );

  useEffect(() => {
    void measure(false);
  }, [measure]);

  const verdictTone = report?.verdict === "ok" ? "success" : report?.verdict === "broken" ? "error" : "warning";

  return (
    <Modal label={t("quality.title")} onClose={onClose}>
        <div className="modal-head">
          <span className="md-title">{t("quality.title")}</span>
          <IconButton icon="close" label={t("quality.close")} size="small" onClick={onClose} />
        </div>
        <div className="modal-body">
          <p className="lib-hint">
            {[track.title, track.artist].filter(Boolean).join(" · ")}
          </p>
          {error ? <p className="lib-hint danger">{error}</p> : null}
          {!report && busy ? <p className="lib-hint">{t("quality.checking")}</p> : null}
          {report ? (
            <>
              <div className="quality-verdict">
                <Badge tone={verdictTone}>
                  {t("quality." + report.verdict)}
                </Badge>
                <span className="md-body-sm muted">
                  {report.codec.toUpperCase()} · {Math.round(report.sampleRate / 1000)} kHz ·{" "}
                  {report.channels} ch
                </span>
              </div>
              {report.reasons.length ? (
                <ul className="quality-reasons">
                  {report.reasons.map((reason) => (
                    <li key={reason}>
                      <Icon name="error" size={16} />
                      <span>{reason}</span>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="lib-hint">{t("quality.clean")}</p>
              )}
              <dl className="quality-grid">
                <Cell label={t("quality.bits")} value={String(report.bitsPerSample)} />
                <Cell
                  label={t("quality.effective")}
                  value={String(report.effectiveBits)}
                  warn={report.effectiveBits < report.bitsPerSample}
                />
                <Cell label={t("quality.rate")} value={Math.round(report.sampleRate / 1000) + " kHz"} />
                <Cell label={t("quality.duration")} value={clock(report.durationMs)} />
                <Cell label={t("quality.peak")} value={report.peakDb.toFixed(2) + " dB"} />
                <Cell label={t("quality.rms")} value={report.rmsDb.toFixed(2) + " dB"} />
                <Cell
                  label={t("quality.dr")}
                  value={report.dynamicRangeDb.toFixed(1) + " dB"}
                  warn={report.dynamicRangeDb > 0 && report.dynamicRangeDb < 6}
                />
                <Cell
                  label={t("quality.clipping")}
                  value={report.clippingPercent.toFixed(3) + " %"}
                  warn={report.clippingPercent > 0.05}
                />
                <Cell
                  label={t("quality.cutoff")}
                  value={
                    report.spectralCutoffHz
                      ? (report.spectralCutoffHz / 1000).toFixed(1) + " kHz"
                      : t("quality.cutoffNone")
                  }
                  warn={Boolean(
                    report.spectralCutoffHz &&
                      report.spectralCutoffHz < report.sampleRate * 0.36,
                  )}
                />
                <Cell
                  label={t("quality.md5")}
                  value={
                    report.md5Ok === null
                      ? t("quality.md5None")
                      : report.md5Ok
                        ? t("quality.md5Match")
                        : t("quality.md5Mismatch")
                  }
                  warn={report.md5Ok === false}
                />
              </dl>
              <p className="lib-hint">{t("quality.note")}</p>
            </>
          ) : null}
        </div>
        <div className="modal-foot">
          <Button variant="text" onClick={onClose}>
            {t("quality.close")}
          </Button>
          <Button
            variant="tonal"
            icon="refresh"
            disabled={busy}
            onClick={() => void measure(true)}
          >
            {t("quality.refresh")}
          </Button>
        </div>
    </Modal>
  );
}

function Cell({ label, value, warn }: { label: string; value: string; warn?: boolean }) {
  return (
    <div className={"quality-cell" + (warn ? " warn" : "")}>
      <dt>{label}</dt>
      <dd>{value}</dd>
    </div>
  );
}

/// Milliseconds as m:ss, the way the rest of the list shows a length.
function clock(ms: number): string {
  if (!ms) return "—";
  const total = Math.round(ms / 1000);
  return Math.floor(total / 60) + ":" + String(total % 60).padStart(2, "0");
}
