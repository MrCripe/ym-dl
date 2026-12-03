import { useEffect, useState } from "react";
import { api, type LibraryTrack, type MetadataProposal, type SearchTrack } from "../lib/api";
import { useApp } from "../lib/store";
import { useT } from "../lib/i18n";
import { Button, IconButton, Modal } from "./ui";

/// Field keys the sheet can label. Anything else is shown by its own name.
const LABELS: Record<string, string> = {
  title: "meta.fieldTitle",
  artist: "meta.fieldArtist",
  album: "meta.fieldAlbum",
  albumArtist: "meta.fieldAlbumArtist",
  genre: "meta.fieldGenre",
  year: "meta.fieldYear",
  trackNumber: "meta.fieldTrack",
  discNumber: "meta.fieldDisc",
  label: "meta.fieldLabel",
  composer: "meta.fieldComposer",
  isrc: "meta.fieldIsrc",
  explicit: "meta.fieldExplicit",
  comment: "meta.fieldComment",
};

/**
 * The "before and after" the metadata lookup offers.
 *
 * Nothing is written until the button is pressed: the list is the point of the
 * screen. The catalogue names the track and the free catalogues fill in the
 * credits, so a row that would not change is left out entirely instead of
 * asking for a confirmation that changes nothing.
 */
export default function MetadataSheet({
  track,
  onClose,
  onApplied,
}: {
  track: LibraryTrack;
  onClose: () => void;
  onApplied: () => void;
}) {
  const t = useT();
  const toast = useApp((state) => state.toast);
  const [proposal, setProposal] = useState<MetadataProposal | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    setBusy(true);
    api
      .trackMetadataPreview(track.id)
      .then((answer) => {
        if (alive) setProposal(answer);
      })
      .catch((failure: Error) => {
        if (alive) setError(String(failure.message));
      })
      .finally(() => {
        if (alive) setBusy(false);
      });
    return () => {
      alive = false;
    };
  }, [track.id]);

  const apply = async () => {
    if (!proposal) return;
    setBusy(true);
    try {
      await api.libraryUpdate(track.id, proposal.patch);
      toast(t("meta.saved", { count: proposal.diffs.length }), "success");
      onApplied();
      onClose();
    } catch (failure) {
      toast(String((failure as Error).message), "error");
    } finally {
      setBusy(false);
    }
  };

  /// Ties the file to another catalogue row and fetches the better copy right
  /// away: picking the right track is only useful if the file is replaced.
  const link = async (candidate: SearchTrack) => {
    setBusy(true);
    try {
      await api.libraryLink(track.id, candidate.id);
      // Replaced right away: linking is only useful if the file becomes better.
      // One toast at the end says what happened; a running pass owns the writer,
      // and that refusal is not a failed link.
      try {
        const outcome = await api.libraryUpgrade(track.id);
        if (outcome.status === "upgraded") {
          toast(t("lib.upgraded", { title: track.title, detail: outcome.detail }), "success");
        } else {
          toast(t("lib.alreadyBest", { detail: outcome.detail }), "info");
        }
      } catch {
        toast(t("meta.linked", { title: candidate.title }), "info");
      }
      onApplied();
      onClose();
    } catch (failure) {
      toast(String((failure as Error).message), "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal label={t("meta.title")} onClose={onClose} wide>
        <div className="modal-head">
          <span className="md-title">{t("meta.title")}</span>
          <IconButton icon="close" label={t("meta.close")} size="small" onClick={onClose} />
        </div>
        <div className="modal-body">
          <p className="lib-hint">{[track.title, track.artist].filter(Boolean).join(" · ")}</p>
          {error ? <p className="lib-hint danger">{error}</p> : null}
          {busy && !proposal ? <p className="lib-hint">{t("meta.searching")}</p> : null}
          {proposal && proposal.diffs.length === 0 ? (
            <p className="lib-hint">{proposal.note || t("meta.nothing")}</p>
          ) : null}
          {proposal && proposal.diffs.length > 0 ? (
            <table className="meta-diff">
              <thead>
                <tr>
                  <th>{t("meta.field")}</th>
                  <th>{t("meta.before")}</th>
                  <th>{t("meta.after")}</th>
                </tr>
              </thead>
              <tbody>
                {proposal.diffs.map((diff) => (
                  <tr key={diff.field}>
                    <td>{LABELS[diff.field] ? t(LABELS[diff.field]) : diff.field}</td>
                    <td className="muted">{diff.before || "—"}</td>
                    <td className="meta-after">{diff.after}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : null}
          {proposal?.sources.length ? (
            <p className="lib-hint">{t("meta.sources", { list: proposal.sources.join(", ") })}</p>
          ) : null}
          {proposal && proposal.candidates.length > 1 ? (
            <details className="meta-candidates">
              <summary>{t("meta.otherMatches")}</summary>
              {proposal.candidates.slice(0, 8).map((candidate) => (
                <button
                  key={candidate.id}
                  type="button"
                  className="match-row"
                  disabled={busy}
                  onClick={() => void link(candidate)}
                >
                  <span className="lib-names">
                    <span className="lib-title">{candidate.title}</span>
                    <span className="lib-meta">
                      {[candidate.artist, candidate.album].filter(Boolean).join(" · ")}
                    </span>
                  </span>
                </button>
              ))}
            </details>
          ) : null}
        </div>
        <div className="modal-foot">
          <Button variant="text" onClick={onClose}>
            {t("meta.close")}
          </Button>
          <Button
            variant="filled"
            icon="check"
            disabled={busy || !proposal || proposal.diffs.length === 0}
            onClick={() => void apply()}
          >
            {t("meta.apply")}
          </Button>
        </div>
    </Modal>
  );
}
