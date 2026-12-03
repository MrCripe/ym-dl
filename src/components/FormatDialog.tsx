import { useEffect, useRef, useState } from "react";
import { useT } from "../lib/i18n";
import { Button, IconButton, Modal, Switch } from "./ui";

/// The placeholders a path template understands, as the dialog lists them.
const BASIC_TAGS = ["#title", "#track-artist", "#album", "#number-padded", "#year", "#disc-number-padded"];
const ADVANCED_TAGS = ["#album-artist", "#number", "#disc-number", "#track-id", "#album-id", "#artist-id"];

/// Sample values, so the preview shows a real path instead of the template.
const SAMPLE: Record<string, string> = {
  "#title": "Smells Like Teen Spirit",
  "#track-artist": "Nirvana",
  "#album-artist": "Nirvana",
  "#album": "Nevermind",
  "#year": "1991",
  "#number-padded": "05",
  "#number": "5",
  "#disc-number-padded": "01",
  "#disc-number": "1",
  "#track-id": "140590156",
  "#album-id": "42206349",
  "#artist-id": "12345",
};

/// Renders a template with sample values.
///
/// `extension` is the one the chosen quality writes: a preview that always says
/// `.flac` would promise a file the download does not produce.
export function previewPath(pattern: string, extension = "flac"): string {
  // Longest keys first: `#number-padded` must win over `#number`, or the result
  // reads "05-padded".
  const keys = Object.keys(SAMPLE).sort((left, right) => right.length - left.length);
  let result = pattern;
  for (const key of keys) {
    result = result.split(key).join(SAMPLE[key]);
  }
  return (result.trim() || "—") + "." + extension;
}

export type FormatPreset = { key: string; hint: string; pattern: string };

/**
 * The filename-format sheet.
 *
 * One template, three ways to fill it: a ready-made preset, a chip that inserts
 * a placeholder where the cursor is, or typing. The preview under the field is
 * what makes the template legible — a path with `#number-padded` in it says
 * nothing until it is rendered.
 */
export default function FormatDialog({
  title,
  presets,
  value,
  extension,
  onSave,
  onClose,
}: {
  title: string;
  /// The extension the current quality writes, for the preview.
  extension: string;
  presets: FormatPreset[];
  value: string;
  onSave: (pattern: string) => void;
  onClose: () => void;
}) {
  const t = useT();
  const [draft, setDraft] = useState(value);
  const [advanced, setAdvanced] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);

  // Focus lands in the field: the sheet exists to be typed in, and a modal that
  // opens with nothing focused makes the user click before they can start.
  useEffect(() => {
    const element = field.current;
    if (!element) return;
    element.focus();
    element.setSelectionRange(element.value.length, element.value.length);
  }, []);

  // The field grows to its content: a template that wraps past one line used to
  // hide the rest behind an inner scrollbar inside the sheet's own.
  useEffect(() => {
    const element = field.current;
    if (!element) return;
    element.style.height = "auto";
    element.style.height = `${element.scrollHeight}px`;
  }, [draft]);

  /// Inserts a placeholder at the cursor, which is what a chip is for.
  const insert = (tag: string) => {
    const element = field.current;
    if (!element) {
      setDraft((current) => current + tag);
      return;
    }
    const start = element.selectionStart ?? draft.length;
    const end = element.selectionEnd ?? start;
    const next = draft.slice(0, start) + tag + draft.slice(end);
    setDraft(next);
    // The cursor belongs after what was just inserted, not at the end of the
    // line: a second chip must follow the first.
    requestAnimationFrame(() => {
      element.focus();
      element.setSelectionRange(start + tag.length, start + tag.length);
    });
  };

  const tags = advanced ? [...BASIC_TAGS, ...ADVANCED_TAGS] : BASIC_TAGS;

  return (
    <Modal label={title} onClose={onClose} wide>
        <div className="modal-head">
          <span className="md-title">{title}</span>
          <IconButton icon="close" label={t("format.cancel")} size="small" onClick={onClose} />
        </div>
        <div className="modal-body">
          <p className="lib-hint">{t("format.hint")}</p>

          {presets.length ? (
            <div className="format-presets">
              <span className="format-label">{t("format.presets")}</span>
              <div className="layout-presets">
                {presets.map((preset) => (
                  <button
                    key={preset.key}
                    type="button"
                    className={"layout-chip" + (draft === preset.pattern ? " active" : "")}
                    aria-pressed={draft === preset.pattern}
                    onClick={() => setDraft(preset.pattern)}
                  >
                    <span className="layout-chip-name">{t(preset.key)}</span>
                    <span className="layout-chip-hint">{t(preset.hint)}</span>
                  </button>
                ))}
              </div>
            </div>
          ) : null}

          <label className="format-label" htmlFor="format-field">
            {t("format.field")}
          </label>
          <textarea
            id="format-field"
            ref={field}
            className="format-input"
            rows={3}
            spellCheck={false}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
          />

          <span className="format-label">{t("format.insert")}</span>
          <div className="format-tags">
            {tags.map((tag) => (
              <button key={tag} type="button" className="format-tag" onClick={() => insert(tag)}>
                {tag}
              </button>
            ))}
          </div>

          <div className="setting-row">
            <div className="texts">
              <div className="name">{t("format.advanced")}</div>
              <div className="desc">{t("format.advancedDesc")}</div>
            </div>
            <div className="control">
              <Switch checked={advanced} onChange={setAdvanced} label={t("format.advanced")} />
            </div>
          </div>

          <div className="format-preview">
            <span className="format-label">{t("format.preview")}</span>
            <code>{previewPath(draft, extension)}</code>
          </div>
        </div>
        <div className="modal-foot">
          <Button variant="text" onClick={onClose}>
            {t("format.cancel")}
          </Button>
          <Button
            variant="filled"
            disabled={!draft.trim()}
            onClick={() => {
              onSave(draft.trim());
              onClose();
            }}
          >
            {t("format.save")}
          </Button>
        </div>
    </Modal>
  );
}
