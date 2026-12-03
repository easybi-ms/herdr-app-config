// props.layout: the layout whose background this sets.
import { View, div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { exec, appHome, readTextFile, writeTextFile, notify, props, theme } from "herdr";

// Herdr caches a background image by path, so each copy gets a new file name.
const COPY_WALLPAPER = `set -e
cd "$1/backgrounds"
source=$(osascript -e 'tell application "System Events" to get picture of desktop 1')
name="desktop-$(date +%s).jpeg"
sips -Z 2560 -s format jpeg "$source" --out "$name" >/dev/null
echo "$name"`;

const REMOVE_OLD_COPIES = `cd "$1/backgrounds" && for f in desktop*.jpeg; do grep -qF "$f" ../layouts/*.json || rm -f "$f"; done`;

export default class WallpaperSync extends View {
  init() {
    this.busy = false;
  }

  sync(cx) {
    if (this.busy) return;
    this.busy = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const copied = await exec("sh", ["-c", COPY_WALLPAPER, "sh", appHome()]);
        if (copied.code !== 0) throw new Error(copied.stderr.trim() || "Couldn't copy the wallpaper.");
        const fileName = copied.stdout.trim();
        const layoutPath = `${appHome()}/layouts/${props()?.layout ?? "glass"}.json`;
        const before = await readTextFile(layoutPath);
        const layout = JSON.parse(before);
        layout.background = { image: `backgrounds/${fileName}`, fit: "cover" };
        await writeTextFile(layoutPath, JSON.stringify(layout, null, 2) + "\n", before);
        await exec("sh", ["-c", REMOVE_OLD_COPIES, "sh", appHome(), fileName]);
      } catch (e) {
        notify({ title: "Wallpaper not updated", body: String(e.message ?? e), level: "error" });
      }
      this.busy = false;
      cx.notify();
    });
  }

  render() {
    const t = theme();
    return h_flex().size_full().items_center().justify_center()
      .child(h_flex().id("wallpaper-sync").size(30).items_center().justify_center().rounded(6).cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .tooltip(this.busy ? "Updating the background…" : "Use the current desktop wallpaper as the background")
        .on_click((_e, cx) => this.sync(cx))
        .child(svg("mods/wallpaper-sync/picture.svg").size(16).flex_none().text_color(this.busy ? t.dim : t.ansi2)
          .when(Boolean(this.busy), (el) => el.loop("opacity", { from: 0.35, to: 1, period: 900 }))));
  }
}
