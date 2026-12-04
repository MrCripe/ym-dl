import { useEffect, useRef, useState } from "react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { api, type LibraryTrack } from "../lib/api";
import { useApp } from "../lib/store";
import { useT } from "../lib/i18n";
import { Button, Icon } from "./ui";

/**
 * The cover of one file, with the button that replaces it.
 *
 * It lives inside the two sheets that edit a track — the tag editor and the
 * metadata lookup — rather than on the library row: picking a picture is an edit
 * like any other, and a row that silently rewrites the file on a click is not
 * where a user expects one.
 */
export default function CoverField({
  track,
  onChanged,
}: {
  track: LibraryTrack;
  /// Called with the new picture as a data URL after the file was rewritten.
  onChanged: (cover: string) => void;
}) {
  const t = useT();
  const toast = useApp((state) => state.toast);
  const [cover, setCover] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    api
      .libraryCover(track.id)
      .then((value) => {
        if (alive.current) setCover(value);
      })
      .catch(() => undefined);
    return () => {
      alive.current = false;
    };
  }, [track.id]);

  const pick = async () => {
    setBusy(true);
    try {
      const picked = await openDialog({
        multiple: false,
        filters: [{ name: t("lib.coverImage"), extensions: ["jpg", "jpeg", "png", "webp"] }],
      });
      // The dialog returns a string, an array or null depending on the build;
      // only a plain path is something to open.
      if (typeof picked !== "string") return;
      await api.librarySetCover(track.id, picked);
      const fresh = await api.libraryCover(track.id);
      setCover(fresh);
      onChanged(fresh ?? "");
      toast(t("lib.coverSaved"), "success");
    } catch (error) {
      toast(String((error as Error).message), "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="cover-field">
      <div className="cover-field-preview">
        {cover ? (
          <img src={cover} alt="" decoding="async" />
        ) : (
          <Icon name="album" size={40} />
        )}
      </div>
      <Button variant="outlined" icon="upload_file" disabled={busy} onClick={() => void pick()}>
        {t("meta.pickCover")}
      </Button>
    </div>
  );
}
