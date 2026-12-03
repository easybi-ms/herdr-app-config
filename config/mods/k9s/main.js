import { View, div, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { exec, home, checking, spaces, panes, settings, run, props, closeOverlay, theme } from "herdr";

const CHEATSHEET_WIDTH = 300;
const KEY_COLUMN = 64;
const DANGER_INDENT = 10;
const JUMPS = [":deploy", ":pods", ":svc", ":ing", ":events", ":ns", ":ctx"];
const SECTIONS = [
  { title: "Find", rows: [
    [["/"], "Filter the list"],
    [["0", "9"], "Namespace, 0 shows all", "–"],
    [["⏎"], "Open the selected item"],
    [["esc"], "Go back"],
    [["⌃", "A"], "Every resource type"],
  ] },
  { title: "Inspect", rows: [
    [["d"], "Describe"],
    [["y"], "Show YAML"],
    [["l"], "Logs, 0 from start, w wraps"],
    [["?"], "Keys for this view"],
  ] },
  { title: "Act", rows: [
    [["s"], "Shell into a pod, scale a deployment"],
    [["r"], "Restart a deployment"],
    [["⇧", "F"], "Port-forward"],
    [["e"], "Edit live YAML"],
  ] },
  { title: "Careful", danger: true, rows: [
    [["⌃", "K"], "Kill a pod"],
    [["⌃", "D"], "Delete"],
  ] },
];

export default class K9s extends View {
  init(_props, cx) {
    if (props()?.button || props()?.cheatsheet) return;
    this.configs = null;
    this.at = 0;
    this.handle = cx.focus_handle();
    this.handle.focus();
    if (checking()) return;
    cx.spawn(async (cx) => {
      const kube = `${home()}/.kube`;
      const found = await exec("find", [kube, "-maxdepth", "1", "-type", "f"]);
      const files = found.stdout.split("\n").filter(Boolean);
      const kubeconfigs = files.length ? await exec("grep", ["-l", "-s", "kind: Config", ...files]) : { stdout: "" };
      this.configs = kubeconfigs.stdout.split("\n").filter(Boolean).sort();
      cx.notify();
    });
  }

  close() {
    closeOverlay(props().overlay);
  }

  open(path) {
    this.close();
    const space = spaces().find((s) => s.active);
    const name = path.split("/").pop().replace(/\.ya?ml$/, "");
    run("tab.new", { name: `k9s · ${name}`, space: space?.id, argv: ["k9s", "--kubeconfig", path, "--all-namespaces", "--command", "deploy"] });
    run("pane.split", { direction: "right", mod: "k9s", props: { cheatsheet: true } });
  }

  toggleButton() {
    const t = theme();
    return h_flex().size_full().items_center().justify_center()
      .child(h_flex().id("k9s-toggle").h(28).px(10).gap(6).items_center().rounded(7).text_size(12.5).cursor_pointer()
        .text_color(t.muted)
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click(() => run("mod.open", { name: "k9s" }))
        .child(svg("mods/k9s/helm.svg").size(15).flex_none())
        .child(div().child("k9s")));
  }

  // Only a just-split cheatsheet holds focus; reopened tabs keep the width the person left.
  fitOnce(size) {
    if (this.fitted) return;
    this.fitted = true;
    const justSplit = panes().find((p) => p.focused && p.mod === "k9s");
    if (!justSplit) return;
    const width = size.width / (settings().zoom ?? 1);
    if (width > CHEATSHEET_WIDTH) run("pane.resize", { pane: justSplit.pane, direction: "right", px: Math.round(width - CHEATSHEET_WIDTH) });
    run("pane.go", { direction: "left" });
  }

  keycap(label, t, tone = t.foreground) {
    return div().h(22).min_w(22).px(6).flex().items_center().justify_center().flex_none()
      .rounded(5).bg(t.raised).border_1().border_b_2().border_color(t.input)
      .font_family(settings().font_family ?? "JetBrains Mono").text_size(11.5).font_medium().text_color(tone)
      .child(label);
  }

  cheatsheet() {
    const t = theme();
    const heading = (title, tone = t.dim) => div().text_size(12).font_semibold().text_color(tone).child(title);
    return v_flex().id("k9s-cheatsheet").size_full().bg(t.surface).px(14).py(14).gap(18).text_size(12.5).overflow_y_scrollbar()
      .on_size_change((size) => this.fitOnce(size))
      .child(v_flex().gap(8)
        .child(heading("Jump to"))
        .child(h_flex().flex_wrap().gap(5).children(JUMPS.map((jump) => this.keycap(jump, t, t.accent)))))
      .children(SECTIONS.map((section) => v_flex().gap(7)
        .when(section.danger, (el) => el.pl(DANGER_INDENT).border_l_2().border_color(t.blocked))
        .child(heading(section.title, section.danger ? t.blocked : t.dim))
        .children(section.rows.map(([caps, what, joiner]) => h_flex().gap(10).items_center()
          .child(h_flex().w(section.danger ? KEY_COLUMN - DANGER_INDENT - 2 : KEY_COLUMN).flex_none().gap(3).items_center()
            .children(caps.flatMap((cap, i) => i && joiner
              ? [div().text_color(t.dim).child(joiner), this.keycap(cap, t)]
              : [this.keycap(cap, t)])))
          .child(div().flex_1().line_height(1.35).text_color(section.danger ? t.foreground : t.muted).child(what))))));
  }

  render() {
    if (props()?.button) return this.toggleButton();
    if (props()?.cheatsheet) return this.cheatsheet();
    const t = theme();
    const configs = this.configs ?? [];
    return v_flex().id("k9s").track_focus(this.handle).w_full().h(Math.min(560, 60 + Math.max(1, configs.length) * 30)).bg(t.popover).p(8).gap(2).text_size(12.8)
      .on_key_down((e, cx) => {
        const k = e.key;
        const digit = /^[1-9]$/.test(k) ? configs[Number(k) - 1] : null;
        if (k === "escape") return this.close();
        if (k === "enter" && configs[this.at]) return this.open(configs[this.at]);
        if (digit) return this.open(digit);
        if (!configs.length) return;
        if (k === "down") this.at = (this.at + 1) % configs.length;
        else if (k === "up") this.at = (this.at + configs.length - 1) % configs.length;
        else return;
        cx.stop_propagation();
        cx.notify();
      })
      .child(div().px(9).pt(4).pb(6).text_size(11).text_color(t.dim).child("k9s — pick a kubeconfig"))
      .when(this.configs === null, (el) => el.child(div().px(9).text_color(t.dim).child("Reading ~/.kube…")))
      .when(this.configs?.length === 0, (el) => el.child(div().px(9).text_color(t.dim).child("No kubeconfigs in ~/.kube")))
      .child(v_flex().flex_1().min_h(0).overflow_y_scrollbar().children(configs.map((path, i) =>
        h_flex().id(`k9s-${i}`).h(30).px(9).gap(10).rounded(7).items_center().flex_none()
          .text_color(t.foreground)
          .when(i === this.at, (el) => el.bg(t.selected))
          .hover((s) => s.bg(t.selected))
          .on_click(() => this.open(path))
          .child(div().flex_1().child(path.split("/").pop()))
          .child(div().text_size(11).text_color(t.dim).child(i < 9 ? String(i + 1) : "")))));
  }
}
