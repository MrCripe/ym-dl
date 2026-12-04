import { useEffect, useRef, useState, type ReactNode } from "react";
import FormatDialog, { previewPath } from "../components/FormatDialog";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { openUrl } from "@tauri-apps/plugin-opener";
import { api, type EnvironmentInfo, type UpdateEntry } from "../lib/api";
import { findUpdate } from "../lib/update";
import { useApp } from "../lib/store";
import { useT, useLang } from "../lib/i18n";
import { Badge, Button, Icon, Segmented, Slider, Switch, TextField } from "../components/ui";

/// The left navigation, in the order the feed presents the sections: the active
/// entry follows the scroll, and two different orders make the highlight jump.
const NAV: { id: string; icon: string; label: string }[] = [
  { id: "account", icon: "person", label: "set.account" },
  { id: "censor", icon: "block", label: "set.censor" },
  { id: "files", icon: "folder", label: "set.files" },
  { id: "layout", icon: "queue_music", label: "set.layout" },
  { id: "tags", icon: "subtitles", label: "set.tags" },
  { id: "what", icon: "tune", label: "set.what" },
  { id: "network", icon: "network_check", label: "set.network" },
  { id: "flac", icon: "audio_file", label: "set.flac" },
  { id: "extras", icon: "queue_music", label: "set.extras" },
  { id: "appearance", icon: "palette", label: "set.appearance" },
  { id: "updates", icon: "system_update", label: "set.updates" },
  { id: "token", icon: "key", label: "set.token" },
  { id: "about", icon: "info", label: "set.about" },
  { id: "playback", icon: "play_arrow", label: "set.playback" },
];

const ACCENTS: { value: string; key: string; color: string }[] = [
  { value: "violet", key: "set.violet", color: "#6750a4" },
  { value: "blue", key: "set.blue", color: "#0061a4" },
  { value: "green", key: "set.green", color: "#006c4c" },
  { value: "teal", key: "set.teal", color: "#00696e" },
  { value: "orange", key: "set.orange", color: "#8b5000" },
  { value: "pink", key: "set.pink", color: "#a4306b" },
];

/**
 * Ready-made file layouts, in the order a person is likely to want them: liked
 * tracks first, then singles, then albums, then the sorting variants.
 *
 * `example` is what the user actually sees: a template alone says nothing about
 * the folder that comes out of it.
 */
type LayoutPreset = { key: string; hint: string; pattern: string; example: string };

/** Presets for liked tracks: unrelated songs, so no album folder makes sense. */
const LIKES_LAYOUTS: LayoutPreset[] = [
  {
    key: "layout.likes",
    hint: "layout.likesHint",
    pattern: "#title",
    example: "Smells Like Teen Spirit.flac",
  },
  {
    key: "layout.likesArtist",
    hint: "layout.likesArtistHint",
    pattern: "#track-artist - #title",
    example: "Nirvana - Smells Like Teen Spirit.flac",
  },
  {
    key: "layout.likesYear",
    hint: "layout.likesYearHint",
    pattern: "#track-artist/#year - #title",
    example: "Nirvana/1991 - Smells Like Teen Spirit.flac",
  },
];

/** Presets for albums: an album is a folder with numbered tracks inside. */
const ALBUM_LAYOUTS: LayoutPreset[] = [
  {
    key: "layout.album",
    hint: "layout.albumHint",
    pattern: "#album-artist/#album/#number-padded #title",
    example: "Nirvana/Nevermind/05 Smells Like Teen Spirit.flac",
  },
  {
    key: "layout.year",
    hint: "layout.yearHint",
    pattern: "#album-artist/#year - #album/#number-padded #title",
    example: "Nirvana/1991 - Nevermind/05 Smells Like Teen Spirit.flac",
  },
  {
    key: "layout.flat",
    hint: "layout.flatHint",
    pattern: "#number-padded #title",
    example: "05 Smells Like Teen Spirit.flac",
  },
];

/** Presets for a loose track: no album context, so the artist leads. */
const SINGLE_LAYOUTS: LayoutPreset[] = [
  {
    key: "layout.single",
    hint: "layout.singleHint",
    pattern: "#track-artist - #title",
    example: "Nirvana - Smells Like Teen Spirit.flac",
  },
  {
    key: "layout.singleFlat",
    hint: "layout.singleFlatHint",
    pattern: "#title",
    example: "Smells Like Teen Spirit.flac",
  },
  {
    key: "layout.singleAlbum",
    hint: "layout.singleAlbumHint",
    pattern: "#album-artist/#album/#number-padded #title",
    example: "Nirvana/Nevermind/05 Smells Like Teen Spirit.flac",
  },
];

export default function SettingsPage() {
  const t = useT();
  const lang = useLang();
  const draft = useApp((state) => state.settingsDraft);
  const patch = useApp((state) => state.patchSettings);
  const resetToken = useApp((state) => state.resetToken);
  const toast = useApp((state) => state.toast);
  const account = useApp((state) => state.account);
  const censorCount = useApp((state) => state.censorCount);

  // Which nav entry is lit. It follows the scroll, so it is state rather than a
  // constant: the user reads it as "where am I", not "where did I click last".
  const [active, setActive] = useState<string>(NAV[0].id);
  const feed = useRef<HTMLDivElement>(null);
  /// The section a smooth scroll is heading for.
  ///
  /// A jump passes every section between the two ends, and the spy lit each of
  /// them on the way: the highlight ran down the list and blinked back, which is
  /// exactly what "моргает" looked like. While a jump is in flight the spy is
  /// muted, and the entry stays on the destination.
  const jumping = useRef<string | null>(null);
  const jumpTimer = useRef(0);

  /// Scrolls the feed to a section and marks it active at once: waiting for the
  /// scroll to settle would make the click feel ignored.
  const jump = (id: string) => {
    const container = feed.current;
    const target = container?.querySelector<HTMLElement>(`[data-section="${id}"]`);
    if (!container || !target) return;
    setActive(id);
    jumping.current = id;
    window.clearTimeout(jumpTimer.current);
    // A fallback for the browsers without `scrollend`: the jump is at most a
    // screenful, so a second covers it with room to spare.
    jumpTimer.current = window.setTimeout(() => {
      jumping.current = null;
    }, 900);
    // The section header, not the card: a card scrolled to its own top hides the
    // title that says which section this is.
    const offset =
      target.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop - 12;
    container.scrollTo({ top: Math.max(0, offset), behavior: "smooth" });
  };

  // The active entry follows the scroll, with a band across the top of the feed:
  // the lit entry is the one being read, not the one nearest the pointer.
  useEffect(() => {
    const container = feed.current;
    if (!container) return;
    const titles = Array.from(container.querySelectorAll<HTMLElement>("[data-section]"));
    if (!titles.length) return;
    const onScroll = () => {
      if (jumping.current !== null) return;
      const band = container.getBoundingClientRect().top + 80;
      let current = titles[0].dataset.section ?? NAV[0].id;
      for (const title of titles) {
        if (title.getBoundingClientRect().top <= band) {
          current = title.dataset.section ?? current;
        }
      }
      setActive(current);
    };
    // The jump ends where it was aimed; the spy takes over again from there.
    const onEnd = () => {
      jumping.current = null;
    };
    container.addEventListener("scroll", onScroll, { passive: true });
    container.addEventListener("scrollend", onEnd);
    onScroll();
    return () => {
      container.removeEventListener("scroll", onScroll);
      container.removeEventListener("scrollend", onEnd);
      window.clearTimeout(jumpTimer.current);
    };
  }, []);
  const [env, setEnv] = useState<EnvironmentInfo | null>(null);
  const [updates, setUpdates] = useState<UpdateEntry[] | null>(null);
  const [checking, setChecking] = useState(false);

  useEffect(() => {
    api.environment().then(setEnv).catch(() => undefined);
  }, []);

  const checkUpdates = async () => {
    setChecking(true);
    try {
      const list = await api.updates();
      setUpdates(list);
      // The updater reads the release manifest and knows whether it can install
      // the new build in place, which the plain version check cannot say.
      const available = await findUpdate();
      // The banner is what installs it; keeping the two in sync means the same
      // version is offered everywhere instead of each screen asking on its own.
      useApp.setState({ availableUpdate: available });
      if (available) {
        toast(t("set.updateFound", { version: available.version }), "info");
      } else {
        toast(t("set.upToDate"), "success");
      }
    } catch (error) {
      // "Nothing to install" and "the check failed" are different answers; the
      // second one must not be shown as a green "you are up to date".
      useApp.setState({ availableUpdate: null });
      toast(t("set.updateFailed", { error: (error as Error).message }), "error");
    } finally {
      setChecking(false);
    }
  };

  if (!draft) return null;

  const expiry = account?.expires ? formatExpiry(account.expires, lang) : "";

  return (
    <div className="page settings-page">
      <nav className="settings-nav" aria-label={t("set.sectionsDesc")}>
        {NAV.map((item) => (
          <button
            key={item.id}
            type="button"
            className={"settings-nav-item" + (active === item.id ? " active" : "")}
            aria-current={active === item.id ? "true" : undefined}
            onClick={() => jump(item.id)}
          >
            {/* The glyph never changes shape: switching between outlined and
                filled made the icon blink on every scroll step. The active row
                is told by its background and colour instead. */}
            <Icon name={item.icon} />
            <span>{t(item.label)}</span>
          </button>
        ))}
      </nav>

      <div className="settings-feed" ref={feed}>
        <div className="page-header">
          <div>
            <h1>{t("set.title")}</h1>
          </div>
        </div>

        <Section id="account" icon="person" title={t("set.account")}>
          <Row
            name={t("wiz.account")}
            desc={account ? account.login : t("set.accountDesc")}
            control={
              account ? (
                <Badge tone={account.hasPlus ? "success" : "error"}>
                  {account.hasPlus ? t("set.plusActive") : t("set.plusInactive")}
                </Badge>
              ) : (
                <Badge tone="neutral">{t("set.unknown")}</Badge>
              )
            }
          />
          <Row
            name={t("set.subUntil")}
            desc={t("set.subUntilDesc")}
            control={
              <Badge tone={expiry ? "primary" : "neutral"}>{expiry || t("set.subNoData")}</Badge>
            }
          />
          {/* Only shown when the fallback is actually in use: a password store that
              answered is the normal case and needs no comment. */}
          {env?.tokenFile ? (
            <Row
              name={t("set.tokenFile")}
              desc={t("set.tokenFileDesc")}
              control={<Badge tone="warning" icon="warning">{t("set.tokenFileBadge")}</Badge>}
            />
          ) : null}
          <Row
            name={t("set.lossless")}
            desc={
              account?.losslessOk === false
                ? `${t("set.losslessNo")} ${account.probeCodec} ${account.probeBitrate} kbps`
                : account?.losslessOk
                  ? t("set.losslessOk")
                  : t("wiz.losslessUnchecked")
            }
            control={
              <Button
                variant="text"
                size="compact"
                icon="refresh"
                onClick={async () => {
                  try {
                    const info = await api.probeLossless();
                    useApp.setState({ account: info });
                    toast(
                      info.losslessOk
                        ? t("set.losslessFound")
                        : `${t("set.losslessMissing")} ${info.probeCodec}`,
                      info.losslessOk ? "success" : "error",
                    );
                  } catch (error) {
                    toast(String((error as Error).message), "error");
                  }
                }}
              >
                {t("set.check")}
              </Button>
            }
          />
        </Section>

        <Section id="censor" icon="block" title={t("set.censor")}>
          <Row
            name={t("set.censorBypass")}
            desc={
              // The size of the list is the one thing that tells the user the
              // switch has anything to work with.
              censorCount > 0
                ? `${t("set.censorDesc")} ${t("set.censorCount", { count: censorCount })}`
                : t("set.censorDesc")
            }
            control={
              <Switch
                checked={draft.bypassCensorship}
                label={t("set.censorBypass")}
                onChange={(value) => patch({ bypassCensorship: value })}
              />
            }
          />
        </Section>

        <Section id="files" icon="folder" title={t("set.files")}>
          <Row
            name={t("set.folder")}
            control={
              <div className="field-holder">
                <TextField
                  value={draft.downloadDir}
                  placeholder="~/Music"
                  icon="folder_open"
                  quiet
                  onChange={(value) => patch({ downloadDir: value })}
                />
              </div>
            }
          />
          <Row
            name={t("set.folderPick")}
            desc={t("set.folderPickDesc")}
            control={
              <Button
                variant="tonal"
                size="compact"
                icon="folder_open"
                onClick={async () => {
                  try {
                    const picked = await openDialog({ directory: true, multiple: false });
                    if (typeof picked === "string") patch({ downloadDir: picked });
                  } catch (error) {
                    toast(String((error as Error).message), "error");
                  }
                }}
              >
                {t("set.browse")}
              </Button>
            }
          />
          <Row
            name={t("set.quality")}
            desc={t("set.qualityDesc")}
            control={
              <Segmented
                value={draft.quality}
                onChange={(value) => patch({ quality: value })}
                options={[
                  { value: 0, label: "AAC 64" },
                  { value: 1, label: "AAC 192" },
                  { value: 2, label: "MP3 320" },
                  { value: 3, label: "FLAC" },
                ]}
              />
            }
          />
          <Row
            name={t("set.skipExisting")}
            control={
              <Switch
                checked={draft.skipExisting}
                label={t("set.skipExisting")}
                onChange={(value) => patch({ skipExisting: value })}
              />
            }
          />
        </Section>

        <Section id="layout" icon="queue_music" title={t("set.layout")}>
          <p className="layout-intro">{t("set.layoutDesc")}</p>
          <LayoutGroup
            index={0}
            icon="favorite"
            title={t("set.layoutLikes")}
            note={t("set.layoutLikesNote")}
            presets={LIKES_LAYOUTS}
            value={draft.patternLikes}
            onChange={(value) => patch({ patternLikes: value })}
          />
          <LayoutGroup
            index={1}
            icon="album"
            title={t("set.layoutAlbums")}
            note={t("set.layoutAlbumsNote")}
            presets={ALBUM_LAYOUTS}
            value={draft.patternAlbum}
            onChange={(value) => patch({ patternAlbum: value })}
          />
          <LayoutGroup
            index={2}
            icon="music_note"
            title={t("set.layoutSingles")}
            note={t("set.layoutSinglesNote")}
            presets={SINGLE_LAYOUTS}
            value={draft.patternSingle}
            onChange={(value) => patch({ patternSingle: value })}
          />
        </Section>

        <Section id="tags" icon="subtitles" title={t("set.tags")}>
          <Row
            name={t("set.cover")}
            desc={t("set.coverDesc")}
            control={
              <Switch
                checked={draft.embedCover}
                label={t("set.cover")}
                onChange={(value) => patch({ embedCover: value })}
              />
            }
          />
          <Row
            name={t("set.coverOriginal")}
            desc={t("set.coverOriginalDesc")}
            control={
              <Switch
                checked={draft.coverOriginal}
                label={t("set.coverOriginal")}
                disabled={!draft.embedCover}
                onChange={(value) => patch({ coverOriginal: value })}
              />
            }
          />
          <Row
            name={t("set.coverSize")}
            desc={t("set.coverSizeDesc")}
            control={
              <div className="control wide" style={{ display: "flex", gap: 12 }}>
                <Slider
                  value={draft.coverResolution}
                  min={100}
                  max={1200}
                  step={100}
                  label={t("set.coverSize")}
                  disabled={!draft.embedCover || draft.coverOriginal}
                  onChange={(value) => patch({ coverResolution: value })}
                />
                <span className="value-chip">{draft.coverResolution}px</span>
              </div>
            }
          />
          <Row
            name={t("set.lyrics")}
            desc={t("set.lyricsDesc")}
            control={
              <Segmented
                value={draft.lyricsFormat}
                onChange={(value) => patch({ lyricsFormat: value })}
                options={[
                  { value: "none", label: t("set.lyricsNone") },
                  { value: "text", label: t("set.lyricsPlain") },
                  { value: "lrc", label: t("set.lyricsLrc") },
                  { value: "lrc-file", label: t("set.lyricsLrcFile") },
                ]}
              />
            }
          />
          <Row
            name={t("set.lrclib")}
            desc={t("set.lrclibDesc")}
            control={
              <Switch
                checked={draft.lyricsFallback}
                label={t("set.lrclib")}
                disabled={draft.lyricsFormat === "none"}
                onChange={(value) => patch({ lyricsFallback: value })}
              />
            }
          />
          {draft.lyricsFallback && draft.lyricsFormat !== "none" ? (
            <div className="setting-note">
              <Badge tone="warning">{t("set.lrclibBadge")}</Badge>
            </div>
          ) : null}
          <Row
            name={t("set.compat")}
            desc={t("set.compatDesc")}
            control={
              <Segmented
                value={draft.compatibilityLevel}
                onChange={(value) => patch({ compatibilityLevel: value })}
                options={[
                  { value: 0, label: "0" },
                  { value: 1, label: "1" },
                ]}
              />
            }
          />
        </Section>

        <Section id="what" icon="tune" title={t("set.what")}>
          <Row
            name={t("set.onlyMusic")}
            desc={t("set.onlyMusicDesc")}
            control={
              <Switch
                checked={draft.onlyMusic}
                label={t("set.onlyMusic")}
                onChange={(value) => patch({ onlyMusic: value })}
              />
            }
          />
          <Row
            name={t("set.stickArtist")}
            desc={t("set.stickArtistDesc")}
            control={
              <Switch
                checked={draft.stickToArtist}
                label={t("set.stickArtist")}
                onChange={(value) => patch({ stickToArtist: value })}
              />
            }
          />
          <Row
            name={t("set.unsafePath")}
            desc={t("set.unsafePathDesc")}
            control={
              <Switch
                checked={draft.unsafePath}
                label={t("set.unsafePath")}
                onChange={(value) => patch({ unsafePath: value })}
              />
            }
          />
        </Section>

        <Section id="network" icon="network_check" title={t("set.network")} collapsible>
          <Row
            name={t("set.parallel")}
            desc={t("set.parallelDesc")}
            control={
              <div className="control wide" style={{ display: "flex", gap: 12 }}>
                <Slider
                  value={draft.concurrent}
                  min={1}
                  max={6}
                  label={t("set.parallel")}
                  onChange={(value) => patch({ concurrent: value })}
                />
                <span className="value-chip">{draft.concurrent}</span>
              </div>
            }
          />
          <Row
            name={t("set.timeout")}
            desc={t("set.timeoutDesc")}
            control={
              <div className="control wide" style={{ display: "flex", gap: 12 }}>
                <Slider
                  value={draft.timeout}
                  min={5}
                  max={120}
                  step={5}
                  label={t("set.timeout")}
                  onChange={(value) => patch({ timeout: value })}
                />
                <span className="value-chip">{draft.timeout} s</span>
              </div>
            }
          />
          <Row
            name={t("set.tries")}
            desc={t("set.triesDesc")}
            control={
              <div className="control wide" style={{ display: "flex", gap: 12 }}>
                <Slider
                  value={draft.tries}
                  min={1}
                  max={6}
                  label={t("set.tries")}
                  onChange={(value) => patch({ tries: value })}
                />
                <span className="value-chip">{draft.tries}</span>
              </div>
            }
          />
          <Row
            name={t("set.retryDelay")}
            desc={t("set.retryDelayDesc")}
            control={
              <div className="control wide" style={{ display: "flex", gap: 12 }}>
                <Slider
                  value={draft.retryDelay}
                  min={0}
                  max={30}
                  label={t("set.retryDelay")}
                  onChange={(value) => patch({ retryDelay: value })}
                />
                <span className="value-chip">{draft.retryDelay} s</span>
              </div>
            }
          />
          <Row
            name={t("set.trackDelay")}
            desc={t("set.trackDelayDesc")}
            control={
              <div className="control wide" style={{ display: "flex", gap: 12 }}>
                <Slider
                  value={draft.delay}
                  min={0}
                  max={30}
                  label={t("set.trackDelay")}
                  onChange={(value) => patch({ delay: value })}
                />
                <span className="value-chip">{draft.delay} s</span>
              </div>
            }
          />
        </Section>

        <Section id="flac" icon="audio_file" title={t("set.flac")}>
          <Row
            name={t("set.extractFlac")}
            desc={t("set.extractFlacDesc")}
            control={
              <Switch
                checked={draft.extractFlac}
                label={t("set.extractFlac")}
                onChange={(value) => patch({ extractFlac: value })}
              />
            }
          />
        </Section>

        <Section id="extras" icon="queue_music" title={t("set.extras")}>
          <Row
            name={t("set.sidecarCover")}
            desc={t("set.sidecarCoverDesc")}
            control={
              <Switch
                checked={draft.sidecarCover}
                label={t("set.sidecarCover")}
                onChange={(value) => patch({ sidecarCover: value })}
              />
            }
          />
          <Row
            name={t("set.writeM3u")}
            desc={t("set.writeM3uDesc")}
            control={
              <Switch
                checked={draft.writeM3u}
                label={t("set.writeM3u")}
                onChange={(value) => patch({ writeM3u: value })}
              />
            }
          />
          {draft.writeM3u ? (
            <Row
              name={t("set.m3uFullOnly")}
              desc={t("set.m3uFullOnlyDesc")}
              control={
                <Switch
                  checked={draft.m3uFullOnly}
                  label={t("set.m3uFullOnly")}
                  onChange={(value) => patch({ m3uFullOnly: value })}
                />
              }
            />
          ) : null}

          <Row
            name={t("set.extendedTags")}
            desc={t("set.extendedTagsDesc")}
            control={
              <Switch
                checked={draft.extendedTags}
                label={t("set.extendedTags")}
                onChange={(value) => patch({ extendedTags: value })}
              />
            }
          />
        </Section>

        <Section id="appearance" icon="palette" title={t("set.appearance")}>
          <Row
            name={t("set.theme")}
            desc={t("set.themeDesc")}
            control={
              <Segmented
                value={draft.theme}
                onChange={(value) => patch({ theme: value })}
                options={[
                  { value: "system", label: t("set.themeSystem") },
                  { value: "light", label: t("set.themeLight") },
                  { value: "dark", label: t("set.themeDark") },
                ]}
              />
            }
          />
          <Row
            name={t("set.language")}
            desc={t("set.languageDesc")}
            control={
              <Segmented
                value={draft.language}
                onChange={(value) => patch({ language: value })}
                options={[
                  { value: "auto", label: t("set.langAuto") },
                  { value: "ru", label: t("set.langRu") },
                  { value: "en", label: t("set.langEn") },
                ]}
              />
            }
          />
          <Row
            name={t("set.accent")}
            desc={t("set.accentDesc")}
            control={
              <div className="accent-row">
                {ACCENTS.map((accent) => (
                  <button
                    key={accent.value}
                    type="button"
                    title={t(accent.key)}
                    aria-label={t(accent.key)}
                    aria-pressed={draft.accent === accent.value}
                    className="accent-swatch"
                    style={{ background: accent.color }}
                    onClick={() => patch({ accent: accent.value })}
                  />
                ))}
              </div>
            }
          />
        </Section>

        <Section id="updates" icon="system_update" title={t("set.updates")}>
          <Row
            name={t("set.autoCheck")}
            desc={t("set.autoCheckDesc")}
            control={
              <Switch
                checked={draft.checkUpdates}
                label={t("set.autoCheck")}
                onChange={(value) => patch({ checkUpdates: value })}
              />
            }
          />
          <Row
            name={t("set.checkNow")}
            desc={t("set.checkNowDesc")}
            control={
              <Button
                variant="tonal"
                size="compact"
                icon="refresh"
                onClick={checkUpdates}
                disabled={checking}
              >
                {checking ? t("set.checking") : t("set.check")}
              </Button>
            }
          />
          {updates?.map((entry) => (
            <div key={entry.kind} className="update-row">
              <div className="names">
                <div className="md-body">{t("set.appName")}</div>
                <div className="md-body-sm muted">{entry.detail}</div>
              </div>
              <Badge tone="neutral">
                {t("set.yours")} {entry.installed}
              </Badge>
              <Badge tone={!entry.checked ? "warning" : entry.newer ? "warning" : "success"}>
                {!entry.checked
                  ? t("set.notChecked")
                  : entry.newer
                    ? `${t("set.availableShort")} ${entry.latest}`
                    : t("set.actual")}
              </Badge>
            </div>
          ))}
        </Section>

        <Section id="token" icon="key" title={t("set.token")}>
          <Row
            name={t("set.configPath")}
            desc={t("set.configPathDesc")}
            control={<span className="path-box">{env?.configPath ?? "—"}</span>}
          />
          <Row
            name={t("set.resetToken")}
            control={
              <Button
                variant="danger-tonal"
                size="compact"
                icon="key"
                onClick={async () => {
                  try {
                    await resetToken();
                  } catch (error) {
                    toast(String((error as Error).message), "error");
                  }
                }}
              >
                {t("set.resetBtn")}
              </Button>
            }
          />
        </Section>

        <Section id="about" icon="info" title={t("set.about")}>
          <Row
            name={t("set.aboutApp")}
            control={<Badge tone="primary">{env?.appVersion ?? "—"}</Badge>}
          />
          <Row
            name={t("set.aboutLinks")}
            desc={t("set.aboutLinksDesc")}
            control={
              <div className="row-actions">
                <Button
                  variant="tonal"
                  size="compact"
                  icon="code"
                  onClick={() =>
                    void openUrl("https://github.com/MrCripe/ym-dl").catch(() => undefined)
                  }
                >
                  GitHub
                </Button>
                <Button
                  variant="tonal"
                  size="compact"
                  icon="history"
                  onClick={() =>
                    void openUrl("https://github.com/MrCripe/ym-dl/blob/master/CHANGELOG.md").catch(
                      () => undefined,
                    )
                  }
                >
                  {t("set.aboutChanges")}
                </Button>
              </div>
            }
          />
        </Section>

        <Section id="playback" icon="play_arrow" title={t("set.playback")}>
          <p className="layout-intro">{t("set.playbackDesc")}</p>
          <div className="hotkey-list">
            {[
              ["Space", "set.hotPlay"],
              ["← →", "set.hotSeek"],
              ["↑ ↓", "set.hotVolume"],
              ["N / P", "set.hotNext"],
              ["L", "set.hotLyrics"],
            ].map(([keys, label]) => (
              <div className="hotkey-row" key={keys}>
                <kbd>{keys}</kbd>
                <span>{t(label)}</span>
              </div>
            ))}
          </div>
        </Section>
      </div>
    </div>
  );
}

/**
 * Turns the API's `2026-12-11T18:55:36+00:00` into a date a person reads.
 *
 * Yandex reports the end of the subscription in UTC; the date is shown in Moscow
 * time, which is what the account page uses.
 */
function formatExpiry(value: string, lang: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat(lang === "en" ? "en-GB" : "ru-RU", {
    day: "numeric",
    month: "long",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "Europe/Moscow",
  }).format(date);
}

/** Sample values used to show what a template produces before it is used. */
/**
 * One source's path template: presets plus a custom field.
 *
 * The three sources are separate because they are genuinely different shapes: a
 * liked track has no album folder, an album does, and a loose track has neither.
 */
function LayoutGroup({
  index,
  icon,
  title,
  note,
  presets,
  value,
  onChange,
}: {
  /** Position in the list: drives the entrance stagger. */
  index: number;
  icon: string;
  title: string;
  note: string;
  presets: LayoutPreset[];
  value: string;
  onChange: (value: string) => void;
}) {
  const t = useT();
  const [editing, setEditing] = useState(false);
  // 0 AAC 64, 1 AAC 192, 2 MP3 320, 3 FLAC: the preview names the real file.
  const quality = useApp((state) => (state.settingsDraft ?? state.settings)?.quality ?? 3);
  const extension = quality >= 3 ? "flac" : quality === 2 ? "mp3" : "m4a";
  const isCustom = !presets.some((preset) => preset.pattern === value);

  return (
    <div className="layout-group" style={{ ["--i" as string]: index }}>
      <div className="layout-group-head">
        <Icon name={icon} />
        <div>
          <span className="layout-name">{title}</span>
          <span className="layout-hint">{note}</span>
        </div>
      </div>

      <div className="layout-presets">
        {presets.map((preset) => (
          <button
            key={preset.key}
            type="button"
            className={`layout-chip${value === preset.pattern ? " active" : ""}`}
            aria-pressed={value === preset.pattern}
            onClick={() => onChange(preset.pattern)}
          >
            <span className="layout-chip-name">{t(preset.key)}</span>
            <span className="layout-chip-hint">{t(preset.hint)}</span>
          </button>
        ))}
      </div>

      <div className="layout-custom">
        <div className="layout-current">
          <code className="layout-pattern">{value || t("set.layoutEmpty")}</code>
          <Button
            variant="tonal"
            size="compact"
            icon="edit"
            onClick={() => setEditing(true)}
          >
            {isCustom ? t("set.layoutCustom") : t("set.layoutCustomOptional")}
          </Button>
        </div>
        {/* Keyed by the template: a new value remounts the element, which is
            what replays the fade on every change. */}
        <code className="layout-preview" key={value}>
          {previewPath(value, extension)}
        </code>
      </div>

      {editing ? (
        <FormatDialog
          title={t("format.title")}
          extension={extension}
          presets={presets}
          value={value}
          onSave={onChange}
          onClose={() => setEditing(false)}
        />
      ) : null}
    </div>
  );
}

function Section({
  id,
  icon,
  title,
  children,
  collapsible = false,
}: {
  /// Stable key for the navigation, independent of the translated heading.
  id: string;
  icon: string;
  title: string;
  children: ReactNode;
  /** Advanced settings start folded: they are rarely touched and the numbers
   *  mean nothing to a first-time user. */
  collapsible?: boolean;
}) {
  const [open, setOpen] = useState(!collapsible);
  return (
    <>
      {/* The nav finds its target by this attribute, and the scroll spy reads it
          back: the id is the only thing that ties the two together. */}
      <div className="section-title" data-section={id}>
        <Icon name={icon} filled />
        {title}
        {collapsible ? (
          <button
            type="button"
            className={`section-toggle${open ? " open" : ""}`}
            aria-expanded={open}
            aria-label={open ? `− ${title}` : `+ ${title}`}
            onClick={() => setOpen((value) => !value)}
          >
            <span className="chevron" aria-hidden />
          </button>
        ) : null}
      </div>
      {open ? <div className="setting-card">{children}</div> : null}
    </>
  );
}

function Row({
  name,
  desc,
  control,
}: {
  name: string;
  desc?: string;
  control: ReactNode;
}) {
  return (
    <div className="setting-row">
      <div className="texts">
        <div className="name">{name}</div>
        {desc ? <div className="desc">{desc}</div> : null}
      </div>
      <div className="control">{control}</div>
    </div>
  );
}
