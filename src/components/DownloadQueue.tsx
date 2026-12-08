import { useRef } from "react";
import { useApp } from "../lib/store";
import { useT } from "../lib/i18n";
import { Button, Icon, IconButton } from "./ui";

/// How many track names a partial selection shows before the rest are counted.
const NAMES_SHOWN = 5;

/**
 * The download queue: what waits for "Начать".
 *
 * A whole album, a whole discography and a playlist each read as one row with
 * their own label, because that is what the user added. A selection that is not
 * complete is a set of files, not a release, so it lists the tracks themselves.
 *
 * Rows are dragged, not stepped: a queue of six albums is rearranged in one
 * gesture instead of eleven clicks on two arrows.
 */
export default function DownloadQueue() {
  const t = useT();
  const queue = useApp((state) => state.queue);
  const reorderQueue = useApp((state) => state.reorderQueue);
  const dequeue = useApp((state) => state.dequeue);
  const clearQueue = useApp((state) => state.clearQueue);
  const start = useApp((state) => state.start);
  const downloading = useApp((state) => state.downloading);
  /// The row being dragged. A ref, not state: the pointermove handler runs
  /// dozens of times per gesture and a re-render on each would be wasted work.
  const dragging = useRef<number | null>(null);

  if (!queue.length) return null;
  const total = queue.reduce((sum, item) => sum + item.count, 0);

  /// Follows the pointer and drops the row where it now is. Live, so the list
  /// shows the result while the gesture is still happening.
  const follow = (event: React.PointerEvent<HTMLDivElement>) => {
    if (dragging.current === null) return;
    const under = document
      .elementFromPoint(event.clientX, event.clientY)
      ?.closest("[data-queue-index]");
    if (!under) return;
    const index = Number(under.getAttribute("data-queue-index"));
    if (Number.isInteger(index)) reorderQueue(dragging.current, index);
  };

  return (
    <div className="queue-card animate-in">
      <div className="queue-head">
        <Icon name="queue_music" />
        <span className="md-title">{t("home.queue")}</span>
        <span className="queue-count">{total}</span>
        <span className="grow" />
        <Button variant="text" size="compact" icon="delete" onClick={clearQueue}>
          {t("home.queueClear")}
        </Button>
        {/* Without this the queue could only be started from a resolved
            selection, which is not what "add first, start later" means. */}
        {downloading ? null : (
          <Button variant="filled" size="compact" icon="play_arrow" onClick={() => void start()}>
            {t("home.start")}
          </Button>
        )}
      </div>

      <div
        className="queue-list"
        onPointerMove={follow}
        onPointerUp={() => {
          dragging.current = null;
        }}
        onPointerCancel={() => {
          dragging.current = null;
        }}
      >
        {queue.map((item, index) => {
          // A release is named once; a partial selection is its own list.
          const release =
            item.batch.full && (item.kind === "album" || item.kind === "artist" || item.kind === "playlist");
          const label = t(`home.queueKind.${item.kind}`);
          return (
            <div className="queue-item" key={item.id} data-queue-index={index}>
              <span
                className="queue-grip"
                title={t("home.queueDrag")}
                onPointerDown={(event) => {
                  if (event.button !== 0) return;
                  dragging.current = item.id;
                  event.currentTarget.setPointerCapture(event.pointerId);
                }}
              >
                <Icon name="drag_indicator" />
              </span>
              {item.cover ? (
                <img className="queue-cover" src={item.cover} alt="" />
              ) : (
                <span className="queue-cover placeholder">
                  <Icon name="music_note" size={16} />
                </span>
              )}
              <div className="queue-body">
                <div className="queue-line">
                  <span className="queue-kind">{label}</span>
                  <span className="queue-item-title truncate">{item.title}</span>
                  {release ? (
                    <span className="queue-item-count">
                      {t("home.trackCount", { count: item.count })}
                    </span>
                  ) : null}
                </div>
                {release ? null : (
                  <div className="queue-names">
                    {item.names.slice(0, NAMES_SHOWN).map((track, position) => (
                      <span className="queue-name truncate" key={`${item.id}-${position}`}>
                        {track.title}
                        <span className="queue-name-artist"> · {track.artist}</span>
                      </span>
                    ))}
                    {item.names.length > NAMES_SHOWN ? (
                      <span className="queue-name muted">
                        {t("home.queueMore", { count: item.names.length - NAMES_SHOWN })}
                      </span>
                    ) : null}
                  </div>
                )}
              </div>
              <IconButton
                icon="close"
                size="small"
                label={t("home.queueRemove")}
                onClick={() => dequeue(item.id)}
              />
            </div>
          );
        })}
      </div>
      <p className="queue-hint">{t("home.queueHint")}</p>
    </div>
  );
}
