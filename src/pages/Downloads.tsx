import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useApp } from "../lib/store";
import { useT, useLang } from "../lib/i18n";
import type { TrackState } from "../lib/api";
import { Badge, Button, Icon, Modal, Progress } from "../components/ui";

const STATUS_ICON: Record<TrackState["status"], { icon: string; spin?: boolean }> = {
  pending: { icon: "schedule" },
  downloading: { icon: "downloading", spin: true },
  ok: { icon: "check_circle" },
  failed: { icon: "error" },
  skipped: { icon: "skip_next" },
  cancelled: { icon: "block" },
};

function formatBytes(value: number, lang: "ru" | "en"): string {
  if (!value) return "";
  const units =
    lang === "en" ? ["B", "KiB", "MiB", "GiB"] : ["Б", "КиБ", "МиБ", "ГиБ"];
  let size = value;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  return `${size.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
}

/**
 * One row of the job list.
 *
 * Memoised on `track` alone: a job://track event copies the tracks array but
 * replaces only the entry it changed, so every other row keeps its identity and
 * skips the render. The row must therefore take no props it builds per render —
 * a callback or a fresh object from the parent would defeat memo.
 */
/// Statuses the user may want explained: the row opens the reason on a click.
const PROBLEM: ReadonlySet<TrackState["status"]> = new Set(["failed", "skipped", "cancelled"]);

const DownloadRow = memo(function DownloadRow({
  track,
  onOpen,
}: {
  track: TrackState;
  /// Called with the row that was clicked, for the ones that carry a reason.
  /// Stable, so the memo above still skips unchanged rows.
  onOpen: (track: TrackState) => void;
}) {
  const t = useT();
  const lang = useLang();
  const state = STATUS_ICON[track.status] ?? STATUS_ICON.pending;
  const problem = PROBLEM.has(track.status);
  const bytes =
    track.status === "downloading" && track.totalBytes > 0
      ? (track.doneBytes / track.totalBytes) * 100
      : track.status === "ok"
        ? 100
        : 0;
  return (
    <div
      className={`download-row ${track.status}` + (problem ? " clickable" : "")}
      // A failed or skipped row is a question: "why this one". The whole row is
      // the answer button, because the reason does not fit on the line.
      onClick={problem ? () => onOpen(track) : undefined}
      role={problem ? "button" : undefined}
      tabIndex={problem ? 0 : undefined}
      onKeyDown={
        problem
          ? (event) => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                onOpen(track);
              }
            }
          : undefined
      }
    >
      <span className="state-icon">
        <Icon
          name={state.icon}
          className={state.spin ? "spin" : ""}
          filled={track.status === "ok"}
        />
      </span>
      <div className="grow stack" style={{ minWidth: 0 }}>
        <span className="truncate md-body">{track.title || track.id}</span>
        <span className="md-body-sm muted truncate">
          {track.artist}
          {track.message ? ` · ${track.message}` : ""}
          {track.status === "downloading" && track.totalBytes > 0
            ? ` · ${formatBytes(track.doneBytes, lang)} / ${formatBytes(track.totalBytes, lang)}`
            : ""}
        </span>
        {track.status === "downloading" ? (
          <div className="bar-wrap">
            <Progress value={bytes} indeterminate={track.totalBytes === 0} />
          </div>
        ) : null}
      </div>
      <span className="md-body-sm muted">{t(`dl.status.${track.status}`)}</span>
      {problem ? <Icon name="info" /> : null}
    </div>
  );
});

/**
 * Why these tracks did not arrive.
 *
 * A job line says "failed" and a three-word reason; the question the user
 * actually has is which track and what exactly happened. This sheet answers
 * both, for one row or for every problem of the same kind.
 */
function ProblemsSheet({
  tracks,
  title,
  onClose,
}: {
  tracks: TrackState[];
  title: string;
  onClose: () => void;
}) {
  const t = useT();
  return (
    <Modal label={title} onClose={onClose} wide>
      <div className="modal-head">
        <span className="md-title">{title}</span>
        <Button variant="text" size="compact" onClick={onClose}>
          {t("lib.cancel")}
        </Button>
      </div>
      <div className="modal-body">
        {tracks.length === 0 ? <p className="lib-hint">{t("dl.problemsEmpty")}</p> : null}
        {tracks.map((track) => (
          <div className="problem-row" key={`${track.id}-${track.index}`}>
            <div className="grow stack" style={{ minWidth: 0 }}>
              <span className="md-body truncate">{track.title || track.id}</span>
              <span className="md-body-sm muted truncate">{track.artist}</span>
              {/* The reason is the point of the sheet: never truncated. */}
              <span className={`md-body-sm problem-reason ${track.status}`}>
                {track.message || t(`dl.status.${track.status}`)}
              </span>
              {track.path ? (
                <span className="md-body-sm muted problem-path">{track.path}</span>
              ) : null}
            </div>
            <Badge
              tone={
                track.status === "failed"
                  ? "error"
                  : track.status === "skipped"
                    ? "warning"
                    : "neutral"
              }
            >
              {t(`dl.status.${track.status}`)}
            </Badge>
          </div>
        ))}
      </div>
    </Modal>
  );
}

export default function Downloads() {
  const t = useT();
  const tracks = useApp((state) => state.tracks);
  const progress = useApp((state) => state.progress);
  const logs = useApp((state) => state.logs);
  const downloading = useApp((state) => state.downloading);
  const stop = useApp((state) => state.stop);
  const jobPaused = useApp((state) => state.jobPaused);
  const setJobPaused = useApp((state) => state.setJobPaused);
  const history = useApp((state) => state.history);
  const historySummary = useApp((state) => state.historySummary);
  const historyLoading = useApp((state) => state.historyLoading);
  const loadHistory = useApp((state) => state.loadHistory);
  const clearHistory = useApp((state) => state.clearHistory);
  const setPage = useApp((state) => state.setPage);
  const openFolder = useApp((state) => state.openFolder);
  const toast = useApp((state) => state.toast);
  const logRef = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<"job" | "history">("job");
  /// The sheet of problems: one kind (the counters) or one track (a row).
  ///
  /// The kind, not the rows: the job keeps running while the sheet is open, and
  /// a copied array would show statuses that no longer match the counters under
  /// it.
  const [problems, setProblems] = useState<{
    title: string;
    kind: TrackState["status"] | "one";
    track?: TrackState;
  } | null>(null);

  // The history is read when the tab is first opened: most launches never look
  // at it, and the query costs a database round trip.
  useEffect(() => {
    if (view === "history") void loadHistory();
  }, [view, loadHistory]);

  const visible = useMemo(() => tracks.filter(Boolean), [tracks]);
  const failed = useMemo(() => visible.filter((track) => track.status === "failed"), [visible]);
  const skipped = useMemo(() => visible.filter((track) => track.status === "skipped"), [visible]);
  const openOne = useCallback(
    (track: TrackState) =>
      setProblems({ title: track.title || track.id, kind: "one", track }),
    [],
  );
  /// The rows the open sheet shows: read from the live list, not a copy.
  const problemRows = useMemo(() => {
    if (!problems) return [];
    if (problems.kind === "one") return problems.track ? [problems.track] : [];
    return visible.filter((track) => track.status === problems.kind);
  }, [problems, visible]);
  const percent = progress && progress.total > 0 ? (progress.done / progress.total) * 100 : 0;

  useEffect(() => {
    // Instant, not smooth: lines arrive several times a second, and overlapping
    // smooth scrolls fight each other and read as a jitter.
    logRef.current?.scrollTo({ top: logRef.current.scrollHeight });
  }, [logs.length]);

  const folderButton = (
    <Button
      variant="tonal"
      icon="folder_open"
      onClick={() => {
        void openFolder().catch((error) => toast(String((error as Error).message), "error"));
      }}
    >
      {t("dl.openFolder")}
    </Button>
  );

  const tabs = (
    <div className="view-tabs" role="tablist">
      <button
        type="button"
        role="tab"
        aria-selected={view === "job"}
        className={`view-tab${view === "job" ? " active" : ""}`}
        onClick={() => setView("job")}
      >
        <Icon name="download" />
        {t("dl.title")}
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={view === "history"}
        className={`view-tab${view === "history" ? " active" : ""}`}
        onClick={() => setView("history")}
      >
        <Icon name="history" />
        {t("dl.history")}
      </button>
    </div>
  );

  if (view === "history") {
    const summary = historySummary;
    return (
      <div className="page">
        <div key={view} className="page-narrow animate-in">
          <div className="page-header">
            <div>
              <h1>{t("dl.title")}</h1>
              <p>{t("dl.subtitle")}</p>
            </div>
            <div className="row">
              {folderButton}
              {history.length ? (
                <Button
                  variant="danger-tonal"
                  icon="delete_sweep"
                  onClick={() => void clearHistory()}
                >
                  {t("dl.historyClear")}
                </Button>
              ) : null}
            </div>
          </div>

          {tabs}

          {summary && summary.jobs > 0 ? (
            <div className="history-summary">
              <div className="job-stat">
                <span className="num">{summary.jobs}</span>
                <span className="cap">{t("dl.historyJobs")}</span>
              </div>
              <div className="job-stat">
                <span className="num" style={{ color: "var(--success)" }}>
                  {summary.ok}
                </span>
                <span className="cap">{t("dl.done")}</span>
              </div>
              <div className="job-stat">
                <span className="num" style={{ color: "var(--warning)" }}>
                  {summary.skipped}
                </span>
                <span className="cap">{t("dl.skipped")}</span>
              </div>
              <div className="job-stat">
                <span className="num" style={{ color: "var(--error)" }}>
                  {summary.failed}
                </span>
                <span className="cap">{t("dl.failed")}</span>
              </div>
            </div>
          ) : null}

          {history.length ? (
            <div className="download-list" style={{ marginTop: 16 }}>
              {history.map((entry) => (
                <div className="history-row" key={entry.id}>
                  <Icon name="history" />
                  <div className="grow stack" style={{ minWidth: 0 }}>
                    <span className="truncate md-body">{entry.title}</span>
                    <span className="md-body-sm muted">
                      {new Date(entry.finishedAt * 1000).toLocaleString(undefined, {
                        day: "2-digit",
                        month: "2-digit",
                        year: "numeric",
                        hour: "2-digit",
                        minute: "2-digit",
                      })}
                      {" · "}
                      {t("dl.done")} {entry.ok} {t("home.of")} {entry.total}
                      {entry.skipped ? ` · ${t("dl.skipped")} ${entry.skipped}` : ""}
                      {entry.failed ? ` · ${t("dl.failed")} ${entry.failed}` : ""}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          ) : historyLoading ? (
            <div className="download-list" style={{ marginTop: 16 }}>
              {[0, 1, 2].map((key) => (
                <div key={key} className="skeleton-row" />
              ))}
            </div>
          ) : (
            <div className="empty-state">
              <Icon name="history" />
              <div className="md-title">{t("dl.historyEmpty")}</div>
              <div className="md-body-sm">{t("dl.historyEmptyHint")}</div>
            </div>
          )}
        </div>
      </div>
    );
  }

  // Nothing is running and nothing ran this session. The tabs still have to be
  // there: a previous launch's history lives behind the second one.
  if (!visible.length && !downloading) {
    return (
      <div className="page">
        <div key={view} className="page-narrow animate-in">
          <div className="page-header">
            <div>
              <h1>{t("dl.title")}</h1>
              <p>{t("dl.subtitle")}</p>
            </div>
            {folderButton}
          </div>
          {tabs}
          <div className="empty-state">
            <Icon name="download" />
            <div className="md-title">{t("dl.emptyTitle")}</div>
            <div className="md-body-sm">{t("dl.emptyBody")}</div>
            <Button variant="tonal" icon="home" onClick={() => setPage("home")}>
              {t("dl.toHome")}
            </Button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="page">
      <div key={view} className="page-narrow animate-in">
        <div className="page-header">
          <div>
            <h1>{t("dl.title")}</h1>
            <p>
              {progress
                ? `${progress.done} / ${progress.total} ${t("dl.processed")}`
                : t("dl.preparing")}
            </p>
          </div>
          <div className="row">
            {folderButton}
            {downloading ? (
              <>
                <Button
                  variant="tonal"
                  icon={jobPaused ? "play_arrow" : "pause"}
                  onClick={() => setJobPaused(!jobPaused)}
                >
                  {jobPaused ? t("dl.resume") : t("dl.pause")}
                </Button>
                <Button variant="danger-tonal" icon="stop_circle" onClick={stop}>
                  {t("dl.stop")}
                </Button>
              </>
            ) : (
              <Button variant="tonal" icon="home" onClick={() => setPage("home")}>
                {t("dl.toHome")}
              </Button>
            )}
          </div>
        </div>

        {tabs}

        <div className="job-header">
          <div className="job-ring">
            <svg width="72" height="72" viewBox="0 0 72 72">
              <circle
                cx="36"
                cy="36"
                r="30"
                fill="none"
                stroke="var(--surface-highest)"
                strokeWidth="6"
              />
              <circle
                cx="36"
                cy="36"
                r="30"
                fill="none"
                stroke="var(--primary)"
                strokeWidth="6"
                strokeLinecap="round"
                strokeDasharray={2 * Math.PI * 30}
                strokeDashoffset={2 * Math.PI * 30 * (1 - percent / 100)}
                style={{ transition: "stroke-dashoffset 400ms var(--ease-emphasized)" }}
              />
            </svg>
            <span className="value">{Math.round(percent)}%</span>
          </div>
          <div className="job-stats grow">
            <div className="job-stat">
              <span
                className="num count-pop"
                key={`ok-${progress?.ok ?? 0}`}
                style={{ color: "var(--success)" }}
              >
                {progress?.ok ?? 0}
              </span>
              <span className="cap">{t("dl.done")}</span>
            </div>
            {/* The counters are the natural place to ask "which ones": the
                numbers are useless without the names behind them. */}
            <button
              type="button"
              className="job-stat as-button"
              disabled={!skipped.length}
              onClick={() => setProblems({ title: t("dl.skippedTitle"), kind: "skipped" })}
            >
              <span
                className="num count-pop"
                key={`skip-${progress?.skipped ?? 0}`}
                style={{ color: "var(--warning)" }}
              >
                {progress?.skipped ?? 0}
              </span>
              <span className="cap">{t("dl.skipped")}</span>
            </button>
            <button
              type="button"
              className="job-stat as-button"
              disabled={!failed.length}
              onClick={() => setProblems({ title: t("dl.failedTitle"), kind: "failed" })}
            >
              <span
                className="num count-pop"
                key={`fail-${progress?.failed ?? 0}`}
                style={{ color: "var(--error)" }}
              >
                {progress?.failed ?? 0}
              </span>
              <span className="cap">{t("dl.failed")}</span>
            </button>
            <div className="job-stat">
              <span className="num">{progress?.total ?? visible.length}</span>
              <span className="cap">{t("dl.total")}</span>
            </div>
          </div>
          {downloading ? (
            jobPaused ? (
              <Badge tone="warning" icon="pause">
                {t("dl.paused")}
              </Badge>
            ) : (
              <Badge tone="primary" icon="bolt">
                {progress?.stopping ? t("dl.stopping") : t("dl.working")}
              </Badge>
            )
          ) : progress?.error ? (
            <Badge tone="error" icon="error">
              {t("dl.interrupted")}
            </Badge>
          ) : progress?.cancelled ? (
            <Badge tone="warning" icon="block">
              {t("dl.stopped")}
            </Badge>
          ) : (progress?.failed ?? 0) > 0 ? (
            <Badge tone="error" icon="error">
              {t("dl.withErrors")}
            </Badge>
          ) : (
            <Badge tone="success" icon="task_alt">
              {t("dl.finished")}
            </Badge>
          )}
        </div>

        <Progress value={percent} />

        <div className="download-list" style={{ marginTop: 16 }}>
          {visible.map((track) => (
            <DownloadRow key={`${track.id}-${track.index}`} track={track} onOpen={openOne} />
          ))}
        </div>

        {logs.length ? (
          <div className="log-panel" ref={logRef}>
            {logs.map((line, index) => (
              <div key={index} className={`log-line ${line.level}`}>
                <span className="time">
                  {new Date(line.time).toLocaleTimeString(undefined, { hour12: false })}
                </span>
                <span>{line.message}</span>
              </div>
            ))}
          </div>
        ) : null}
      </div>

      {problems ? (
        <ProblemsSheet
          tracks={problemRows}
          title={problems.title}
          onClose={() => setProblems(null)}
        />
      ) : null}
    </div>
  );
}
