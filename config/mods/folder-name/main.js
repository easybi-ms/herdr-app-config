// Names a sidebar folder (props: {id?, value?}); writes shared "space.folders" itself,
// because the shipped prompt can only answer through an app command.
import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { props, closeOverlay, theme, shared, setShared } from "herdr";

const folders = () => shared("space.folders") ?? { list: [], of: {} };

export default class FolderName extends View {
  init(_props, cx) {
    this.text = props()?.value ?? "";
    this.input = InputState.new({ value: this.text });
    if (this.text) this.input.set_selected_range({ start: 0, end: this.text.length });
    this.input.on("change", (_e, cx) => { this.text = this.input.value(); cx.notify(); });
    this.input.on("submit", () => this.save());
    this.input.focus();
    cx.timer.after(600, () => this.input.focus());
    this.handle = cx.focus_handle();
  }

  save() {
    const { id, overlay } = props();
    const name = this.text.trim();
    closeOverlay(overlay);
    if (!name) return id && this.remove();
    const current = folders();
    const list = id
      ? current.list.map((f) => (f.id === id ? { ...f, name } : f))
      : [...current.list, { id: `f${Date.now()}`, name, open: true }];
    setShared("space.folders", { ...current, list });
  }

  remove() {
    const { id, overlay } = props();
    closeOverlay(overlay);
    const current = folders();
    const of = Object.fromEntries(Object.entries(current.of ?? {}).filter(([, folder]) => folder !== id));
    setShared("space.folders", { list: current.list.filter((f) => f.id !== id), of });
  }

  render() {
    const t = theme();
    const { id, overlay } = props() ?? {};
    const button = (key, text, style, action) => h_flex().id(key).h(32).px(14).items_center().rounded(8)
      .border_1().border_color(style === "primary" ? t.solid : t.input).bg(style === "primary" ? t.solid : t.raised)
      .text_color(style === "primary" ? t.solid_foreground : style === "danger" ? t.blocked : t.foreground)
      .text_size(12.5).font_medium().cursor_pointer().hover((s) => s.opacity(0.88)).on_click(action).child(text);
    return v_flex().id("folder-name").track_focus(this.handle)
      .on_key_down((e, cx) => { if (e.key === "escape") { closeOverlay(overlay); cx.stop_propagation(); } })
      .w_full().min_h(0).p(18).bg(t.popover).text_color(t.foreground)
      .child(h_flex().items_center()
        .child(div().flex_1().text_size(15).font_semibold().child(id ? "Rename folder" : "New folder"))
        .child(div().text_size(11).text_color(t.dim).child("Esc")))
      .child(div().pt(16).pb(7).text_size(11.5).text_color(t.dim).child("Name"))
      .child(Input.new(this.input).h(36).px(10).rounded(9).border_1().border_color(t.accent).bg(t.background).text_size(12.8).text_color(t.foreground))
      .child(div().pt(6).text_size(11.5).text_color(t.dim).child("Drag spaces onto a folder to put them in it."))
      .child(h_flex().pt(20).gap(8)
        .when(Boolean(id), (el) => el.child(button("fn-delete", "Delete folder", "danger", () => this.remove())))
        .child(div().flex_1())
        .child(button("fn-cancel", "Cancel", "plain", () => closeOverlay(overlay)))
        .child(button("fn-save", "Save", "primary", () => this.save())));
  }
}
