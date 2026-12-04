import { useEffect, useState } from "react";
import { api, type LibraryTrack, type LyricsCandidate } from "../lib/api";
import { useApp } from "../lib/store";
import { useT } from "../lib/i18n";
import { Button, Icon, IconButton, Modal } from "./ui";

/**
 * Every text that could be written, side by side.
 *
 * A single "find lyrics" button silently picked one source and one variant. The
 * list makes the choice visible: the source, whether the text carries timings,
 * and the first lines, so a wrong match is caught before it is written.
 */
export default function LyricsPicker({
  track,
  onClose,
  onPicked,
}: {
  track: LibraryTrack;
  onClose: () => void;
  /// Called with the text that was written, so the caller can reload the row.
  onPicked: () => void;
}) {
  const t = useT();
  const toast = useApp((state) => state.toast);
  const [items, setItems] = useState<LyricsCandidate[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let alive = true;
    api
      .lyricsCandidates(track.id)
      .then((found) => {
        if (alive) setItems(found);
      })
      .catch((failure: Error) => {
        if (alive) setError(String(failure.message));
      });
    return () => {
      alive = false;
    };
  }, [track.id]);

  const choose = async (candidate: LyricsCandidate) => {
    if (!candidate.text) return;
    setBusy(true);
    try {
      await api.libraryUpdate(track.id, { lyrics: candidate.text });
      toast(t("lib.lyricsFound"), "success");
      onPicked();
      onClose();
    } catch (failure) {
      toast(String((failure as Error).message), "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal label={t("lyrics.pick")} onClose={onClose} wide>
      <div className="modal-head">
        <span className="md-title">{t("lyrics.pick")}</span>
        <IconButton icon="close" label={t("meta.close")} size="small" onClick={onClose} />
      </div>
      <div className="modal-body">
        <p className="lib-hint">{[track.title, track.artist].filter(Boolean).join(" · ")}</p>
        {error ? <p className="lib-hint danger">{error}</p> : null}
        {items === null ? <p className="lib-hint">{t("meta.searching")}</p> : null}
        <div className="lyrics-list">
          {(items ?? []).map((candidate) => {
            const empty = !candidate.text;
            return (
              <button
                key={candidate.source}
                type="button"
                className={"lyrics-row" + (empty ? " empty" : "")}
                disabled={empty || busy}
                onClick={() => void choose(candidate)}
              >
                <div className="grow stack" style={{ minWidth: 0 }}>
                  <span className="md-title">{candidate.source}</span>
                  <span className="md-body-sm muted">
                    {empty
                      ? t("lyrics.notFound")
                      : `${candidate.synced ? t("lyrics.synced") : t("lyrics.plain")} · ${t("lyrics.lines", { count: candidate.lines })}`}
                  </span>
                  {!empty && candidate.preview ? (
                    <span className="lyrics-preview">{candidate.preview}</span>
                  ) : null}
                </div>
                {empty ? null : <Icon name="arrow_forward" />}
              </button>
            );
          })}
        </div>
      </div>
      <div className="modal-foot">
        <Button variant="text" onClick={onClose}>
          {t("meta.close")}
        </Button>
      </div>
    </Modal>
  );
}
