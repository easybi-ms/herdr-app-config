import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { exec, home, readTextFile, watchFolder, theme, run, layout, props, shared, setShared } from "herdr";
import * as fs from "fs/promises";

const PROJECT = `${home()}/dev/personal/smartxstay/ai-planner`;
const SPECS = `${PROJECT}/specs`;
const COMPLETE = /^(#{1,3} )?(\*\*)?Status(\*\*)?:[ \t]+COMPLETE/m;
const ITERATION_LOG = /^ralph_build_iter_(\d+)_\d{8}_(\d{2})(\d{2})\d{2}\.log$/;
function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

function panelOpen() {
  const panel = find(layout(), "panel");
  return Boolean(panel) && !panel.hidden && find(layout(), "panel-body")?.active === "ralph";
}

const LOOP_PROCESS = "^[^ ]*bash [^ ]*ralph-loop\\.sh";
async function loopIsRunning() {
  const pgrep = await exec("pgrep", ["-f", LOOP_PROCESS]).catch(() => ({ code: 1 }));
  return pgrep.code === 0;
}

const SPIN = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export default class Ralph extends View {
  init(_props, cx) {
    this.specs = [];
    this.running = false;
    this.iteration = null;
    this.showDone = false;
    if (props()?.button) {
      cx.timer.every(5000, (cx) => this.checkRunning(cx));
      this.checkRunning(cx);
      return;
    }
    cx.timer.every(5000, (cx) => { if (panelOpen()) this.refreshLoop(cx); });
    this.refreshLoop(cx);
    cx.spawn(async (cx) => {
      for (;;) {
        await this.loadSpecs(cx);
        await watchFolder(SPECS);
      }
    });
  }

  checkRunning(cx) {
    cx.spawn(async (cx) => {
      const running = await loopIsRunning();
      if (running === this.running) return;
      this.running = running;
      cx.notify();
    });
  }

  toggleButton() {
    const t = theme();
    const open = panelOpen();
    return h_flex().size_full().items_center().justify_center()
      .child(h_flex().id("ralph-toggle").h(28).px(10).gap(6).items_center().rounded(7).text_size(12.5).cursor_pointer()
        .text_color(open ? t.foreground : t.muted).when(open, (el) => el.bg(t.selected))
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click(() => {
          if (open) return run("layout.hide", { id: "panel" });
          const enabled = shared("workspace.panels") ?? ["files", "changes"];
          if (!enabled.includes("ralph")) setShared("workspace.panels", [...enabled, "ralph"]);
          run("layout.select", { stack: "panel-body", child: "ralph" });
          run("layout.show", { id: "panel" });
        })
        .child(svg("mods/ralph/loop.svg").size(15).flex_none().text_color(this.running ? t.working : t.muted)
          .when(this.running, (el) => el.loop("opacity", { from: 0.35, to: 1, period: 1400 })))
        .child(div().child("Ralph")));
  }

  async loadSpecs(cx) {
    const files = (await fs.readdir(SPECS).catch(() => [])).filter((f) => f.endsWith(".md")).sort();
    const specs = await Promise.all(files.map(async (file) => {
      const text = (await readTextFile(`${SPECS}/${file}`)) ?? "";
      const [, number = "", slug = file] = file.match(/^(\d+)-(.+)\.md$/) ?? [];
      const heading = text.match(/^# (?:\d+:\s*)?(.+)$/m)?.[1];
      return { file, number, title: heading ?? slug.replaceAll("-", " "), isDone: COMPLETE.test(text) };
    }));
    if (JSON.stringify(specs) === JSON.stringify(this.specs)) return;
    this.specs = specs;
    cx.notify();
  }

  refreshLoop(cx) {
    cx.spawn(async (cx) => {
      const running = await loopIsRunning();
      const logs = await fs.readdir(`${PROJECT}/logs`).catch(() => []);
      const iteration = logs
        .map((f) => f.match(ITERATION_LOG))
        .filter(Boolean)
        .map(([, n, hh, mm]) => ({ number: Number(n), startedAt: `${hh}:${mm}` }))
        .sort((a, b) => b.number - a.number)[0] ?? null;
      const unchanged = running === this.running && JSON.stringify(iteration) === JSON.stringify(this.iteration);
      if (unchanged) return;
      this.running = running;
      this.iteration = iteration;
      cx.notify();
    });
  }

  openSpec(spec) {
    run("pane.split", { direction: "right", argv: ["less", `${SPECS}/${spec.file}`] });
  }

  render(cx) {
    if (props()?.button) return this.toggleButton();
    const t = theme();
    const incomplete = this.specs.filter((s) => !s.isDone);
    const done = this.specs.filter((s) => s.isDone).reverse();
    const active = this.running ? incomplete[0] : null;
    const upNext = active ? incomplete.slice(1) : incomplete;
    const allComplete = this.specs.length > 0 && incomplete.length === 0;

    const status = allComplete ? "All specs complete" : this.running ? "Ralph is working" : "Ralph is idle";
    const iterationNote = this.iteration
      ? `${this.running ? "Iteration" : "Last iteration"} ${this.iteration.number}, started ${this.iteration.startedAt}`
      : "No iterations logged yet";

    const cell = (spec) => {
      const isActive = spec === active;
      return div().w(6).h(14).rounded(2)
        .when(spec.isDone, (el) => el.bg(t.done))
        .when(isActive, (el) => el.bg(t.working).loop("opacity", { from: 0.35, to: 1, period: 1400 }))
        .when(!spec.isDone && !isActive, (el) => el.border(1).border_color(t.input));
    };

    const specRow = (spec, tone) =>
      h_flex().id(`spec-${spec.file}`).gap(10).px(10).py(5).rounded(6).items_center()
        .hover((s) => s.bg(t.hover))
        .on_click(() => this.openSpec(spec))
        .child(div().w(26).flex_none().text_size(11).text_color(t.muted).child(spec.number))
        .child(div().flex_1().min_w(0).truncate().text_color(tone).child(spec.title));

    const heading = (id, label, count) =>
      h_flex().id(id).gap(6).px(10).pt(18).pb(6).items_baseline()
        .child(div().text_size(12).font_semibold().text_color(t.foreground).child(label))
        .child(div().text_size(12).text_color(t.muted).child(String(count)));

    const nowCard = active
      ? v_flex().id("now").mx(4).mt(14).p(12).gap(6).rounded(8).bg(t.surface)
          .border_l(3).border_color(t.working)
          .hover((s) => s.bg(t.raised))
          .on_click(() => this.openSpec(active))
          .child(h_flex().gap(8).items_center().text_size(12).text_color(t.working)
            .child(div().frames(SPIN, 90).child(SPIN[0]))
            .child(div().child(`Spec ${active.number}`)))
          .child(div().text_size(14).font_medium().line_height(1.35).text_color(t.foreground).child(active.title))
      : div().mx(4).mt(14).p(12).rounded(8).border(1).border_color(t.border)
          .text_size(12).text_color(t.muted)
          .child(allComplete ? "Nothing left in specs/." : "Start ./scripts/ralph-loop.sh to pick up the next spec.");

    return v_flex().size_full().bg(t.chrome).text_size(13)
      .child(v_flex().px(14).pt(14).pb(12).gap(10).border_b(1).border_color(t.border)
        .child(v_flex().gap(2)
          .child(div().text_size(15).font_semibold().text_color(this.running ? t.foreground : t.muted).child(status))
          .child(div().text_size(12).text_color(t.muted).child(iterationNote)))
        .child(h_flex().flex_wrap().gap(3).children(this.specs.map(cell)))
        .child(div().text_size(12).text_color(t.muted).child(`${done.length} of ${this.specs.length} specs done`)))
      .child(v_flex().id("specs").flex_1().overflow_y_scrollbar().px(6).pb(12)
        .child(nowCard)
        .when(upNext.length > 0, (el) => el
          .child(heading("h-next", "Up next", upNext.length))
          .children(upNext.map((s) => specRow(s, t.foreground))))
        .child(heading("h-done", this.showDone ? "Done, newest first" : "Done", done.length)
          .hover((s) => s.text_color(t.foreground))
          .on_click((_e, cx) => { this.showDone = !this.showDone; cx.notify(); })
          .child(div().text_size(12).text_color(t.muted).child(this.showDone ? "hide" : "show")))
        .when(this.showDone, (el) => el.children(done.map((s) => specRow(s, t.muted)))));
  }
}
