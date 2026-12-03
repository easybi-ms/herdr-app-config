// props.button: draw the status-bar toggle instead of the panel.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import { exec, run, layout, props, shared, setShared, settings, theme, focused } from "herdr";
import { projectRoot, composeFiles, composeArgs, composeServices } from "./compose.js";

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

const STANDALONE = "Standalone";
const LOG_LINES = 200;

// Label values can hold commas themselves (config_files lists several paths), so split only
// before something shaped like the next key.
function parseLabels(labels) {
  return Object.fromEntries((labels ?? "").split(/,(?=[\w.\-]+=)/).filter(Boolean).map((pair) => {
    const at = pair.indexOf("=");
    return [pair.slice(0, at), pair.slice(at + 1)];
  }));
}

function stateOf(c) {
  const health = c.HealthStatus || /\((healthy|unhealthy|health: starting)\)/.exec(c.Status)?.[1] || "";
  if (c.State === "running" && health === "unhealthy") return "unhealthy";
  if (c.State === "running" && health.includes("starting")) return "starting";
  if (c.State === "running") return "up";
  if (c.State === "restarting" || c.State === "paused") return c.State;
  const exitCode = Number(/Exited \((\d+)\)/.exec(c.Status)?.[1] ?? 0);
  return exitCode === 0 ? "stopped" : "crashed";
}

function shortAge(status) {
  return status
    .replace(/^Up /, "").replace(/^Exited \(\d+\) /, "").replace(/ ago$/, "").replace(/ \((healthy|unhealthy|health: starting)\)$/, "")
    .replace(/Less than a second/i, "<1s").replace(/About an? hour/i, "1h").replace(/About a minute/i, "1m")
    .replace(/ seconds?/, "s").replace(/ minutes?/, "m").replace(/ hours?/, "h").replace(/ days?/, "d")
    .replace(/ weeks?/, "w").replace(/ months?/, "mo").replace(/ years?/, "y");
}

function parseContainers(stdout) {
  return stdout.split("\n").filter(Boolean).map((line) => {
    const c = JSON.parse(line);
    const labels = parseLabels(c.Labels);
    const service = labels["com.docker.compose.service"] ?? null;
    const hostPorts = [...new Set([...(c.Ports ?? "").matchAll(/:(\d+)->/g)].map((m) => m[1]))];
    return {
      id: c.ID,
      name: c.Names,
      title: service ?? c.Names,
      service,
      configFiles: (labels["com.docker.compose.project.config_files"] ?? "").split(",").filter(Boolean),
      image: c.Image,
      project: labels["com.docker.compose.project"] ?? STANDALONE,
      state: stateOf(c),
      isRunning: c.State === "running",
      age: shortAge(c.Status ?? ""),
      hostPorts,
    };
  });
}

const STATE_ORDER = { unhealthy: 0, crashed: 1, restarting: 2, starting: 3, up: 4, paused: 5, stopped: 6 };

function stacks(containers) {
  const groups = new Map();
  for (const c of containers) groups.set(c.project, [...(groups.get(c.project) ?? []), c]);
  return [...groups.entries()]
    .map(([name, list]) => ({
      name,
      list: list.sort((a, b) => STATE_ORDER[a.state] - STATE_ORDER[b.state] || a.title.localeCompare(b.title)),
      running: list.filter((c) => c.isRunning).length,
    }))
    .sort((a, b) => (b.running > 0) - (a.running > 0) || (a.name === STANDALONE) - (b.name === STANDALONE) || a.name.localeCompare(b.name));
}

function stateColor(state, t) {
  return {
    up: t.ansi2,
    starting: t.working,
    unhealthy: t.ansi3,
    restarting: t.ansi3,
    paused: t.ansi4,
    crashed: t.ansi1,
    stopped: t.dim,
    missing: t.border,
  }[state];
}

function lineColor(line, t) {
  if (/\b(error|fatal|panic|exception|failed)\b/i.test(line)) return t.ansi1;
  if (/\bwarn(ing)?\b/i.test(line)) return t.ansi3;
  return t.muted;
}

function friendlyError(stderr) {
  if (/cannot connect|daemon|docker\.sock/i.test(stderr)) {
    return "Docker isn't reachable. Start OrbStack and the list fills in.";
  }
  return stderr || "docker didn't answer.";
}

export default class Docker extends View {
  init(_props, cx) {
    if (props()?.button) return;
    this.containers = [];
    this.loaded = false;
    this.error = null;
    this.busy = new Set();
    this.showStopped = false;
    this.selected = null;
    this.logs = [];
    this.logScroll = ScrollHandle.new();
    this.cwd = null;
    this.root = null;
    this.showAllFiles = false;
    this.files = [];
    this.fileIndex = 0;
    this.compose = null;
    this.composeError = null;
    this.ticksSinceConfig = 0;
    this.refresh(cx);
    this.syncProject(cx);
    cx.timer.every(3000, (cx) => {
      if (!this.panelOpen()) return;
      this.refresh(cx);
      this.syncProject(cx);
    });
    cx.timer.every(2000, (cx) => {
      if (this.panelOpen() && this.selected) this.loadLogs(cx);
    });
  }

  panelOpen() {
    const panel = find(layout(), "panel");
    return Boolean(panel) && !panel.hidden && find(layout(), "panel-body")?.active === "docker";
  }

  refresh(cx) {
    cx.spawn(async (cx) => {
      try {
        const out = await exec("docker", ["ps", "-a", "--format", "{{json .}}"], { timeout: 10000 });
        if (out.code !== 0) throw new Error(friendlyError(out.stderr.trim()));
        this.containers = parseContainers(out.stdout);
        this.error = null;
        if (this.selected && !this.containers.some((c) => c.id === this.selected)) this.selected = null;
      } catch (e) {
        this.error = String(e.message ?? e);
      }
      this.loaded = true;
      cx.notify();
    });
  }

  // Follows the focused terminal's repo; the config is re-read every ~15s to catch edits.
  syncProject(cx) {
    const cwd = focused()?.cwd;
    const moved = Boolean(cwd) && cwd !== this.cwd;
    this.ticksSinceConfig += 1;
    if (!moved && this.ticksSinceConfig < 5) return;
    this.ticksSinceConfig = 0;
    cx.spawn(async (cx) => {
      try {
        if (moved) {
          this.cwd = cwd;
          const project = await projectRoot(cwd);
          if (project.root !== this.root) {
            this.root = project.root;
            this.showAllFiles = false;
            this.files = await composeFiles(project);
            this.fileIndex = 0;
            this.compose = null;
          }
        }
        await this.loadCompose(cx);
      } catch (e) {
        this.composeError = String(e.message ?? e);
        cx.notify();
      }
    });
  }

  async loadCompose(cx) {
    const file = this.files[this.fileIndex];
    if (!file) {
      this.compose = null;
      cx.notify();
      return;
    }
    try {
      this.compose = await composeServices(file);
      this.composeError = null;
    } catch (e) {
      this.composeError = String(e.message ?? e);
    }
    cx.notify();
  }

  chooseFile(cx, index) {
    this.fileIndex = index;
    this.compose = null;
    cx.spawn(async (cx) => this.loadCompose(cx));
    cx.notify();
  }

  serviceContainer(service) {
    const file = this.files[this.fileIndex];
    return this.containers.find((c) => c.project === this.compose.project && c.service === service.name
      && (!c.configFiles.length || c.configFiles.includes(file.path))) ?? null;
  }

  composeAct(cx, busyKey, args) {
    const file = this.files[this.fileIndex];
    this.busy.add(busyKey);
    cx.notify();
    cx.spawn(async (cx) => {
      const out = await exec("docker", composeArgs(file, args), { cwd: file.dir, timeout: 600000 })
        .catch((e) => ({ code: 1, stderr: String(e) }));
      this.busy.delete(busyKey);
      this.error = out.code === 0 ? null : friendlyError(out.stderr.trim().split("\n").slice(-3).join("\n"));
      this.refresh(cx);
    });
  }

  loadLogs(cx) {
    const id = this.selected;
    cx.spawn(async (cx) => {
      const out = await exec("sh", ["-c", `docker logs --tail ${LOG_LINES} "$1" 2>&1`, "sh", id], { timeout: 10000 })
        .catch((e) => ({ code: 1, stdout: String(e) }));
      if (this.selected !== id) return;
      const lines = out.stdout.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").split("\n").filter((l) => l.trim());
      const changed = lines.length !== this.logs.length || lines[lines.length - 1] !== this.logs[this.logs.length - 1];
      this.logs = lines;
      if (changed && lines.length) this.logScroll.scroll_to_item(lines.length - 1);
      cx.notify();
    });
  }

  select(cx, id) {
    this.selected = this.selected === id ? null : id;
    this.logs = [];
    if (this.selected) this.loadLogs(cx);
    cx.notify();
  }

  act(cx, verb, ids) {
    ids.forEach((id) => this.busy.add(id));
    cx.notify();
    cx.spawn(async (cx) => {
      const out = await exec("docker", [verb, ...ids], { timeout: 120000 }).catch((e) => ({ code: 1, stderr: String(e) }));
      ids.forEach((id) => this.busy.delete(id));
      this.error = out.code === 0 ? null : friendlyError(out.stderr.trim());
      this.refresh(cx);
    });
  }

  toggleButton() {
    const t = theme();
    const open = this.panelOpen();
    return h_flex().size_full().items_center().justify_center()
      .child(h_flex().id("docker-toggle").h(28).px(10).gap(6).items_center().rounded(7).text_size(12.5).cursor_pointer()
        .text_color(open ? t.foreground : t.muted).when(open, (el) => el.bg(t.selected))
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click(() => {
          if (open) return run("layout.hide", { id: "panel" });
          const enabled = shared("workspace.panels") ?? ["files", "changes"];
          if (!enabled.includes("docker")) setShared("workspace.panels", [...enabled, "docker"]);
          run("layout.select", { stack: "panel-body", child: "docker" });
          run("layout.show", { id: "panel" });
        })
        .child(svg("icons/docker.svg").size(15).flex_none().text_color(t.ansi4))
        .child(div().child("Docker")));
  }

  button(id, text, onClick, t, tone = t.foreground) {
    return div().id(id).flex_none().px(8).py(3).rounded(5).text_size(11).cursor_pointer()
      .bg(t.raised).text_color(tone).hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => { cx.stop_propagation(); onClick(cx); }).child(text);
  }

  healthStrip(list, t) {
    return h_flex().w(Math.min(72, list.length * 12)).h(6).gap(2).flex_none()
      .children(list.map((c) => div().flex_1().h_full().rounded(2).bg(stateColor(c.state, t))));
  }

  stackHeader(stack, t) {
    const runningIds = stack.list.filter((c) => c.isRunning).map((c) => c.id);
    const stoppedIds = stack.list.filter((c) => !c.isRunning).map((c) => c.id);
    const isCompose = stack.name !== STANDALONE;
    return h_flex().id(`p-${stack.name}`).px(8).pt(14).pb(6).gap(10).items_center()
      .child(div().flex_1().min_w(0).truncate().text_size(12.5).font_bold()
        .text_color(stack.running ? t.foreground : t.muted).child(stack.name))
      .child(this.healthStrip(stack.list, t))
      .child(div().flex_none().w(28).text_size(11).text_color(t.muted).child(`${stack.running}/${stack.list.length}`))
      .when(isCompose && runningIds.length > 1, (el) => el.child(
        this.button(`stop-all-${stack.name}`, "Stop all", (cx) => this.act(cx, "stop", runningIds), t)))
      .when(isCompose && !runningIds.length && stoppedIds.length > 1, (el) => el.child(
        this.button(`start-all-${stack.name}`, "Start all", (cx) => this.act(cx, "start", stoppedIds), t)));
  }

  portChip(containerId, port, t) {
    return div().id(`port-${containerId}-${port}`).flex_none().px(5).py(1).rounded(4).text_size(10.5)
      .border_1().border_color(t.border).text_color(t.muted).cursor_pointer()
      .hover((s) => s.text_color(t.foreground).border_color(t.accent))
      .tooltip(`Open localhost:${port}`)
      .on_click((_e, cx) => { cx.stop_propagation(); exec("open", [`http://localhost:${port}`]); })
      .child(port);
  }

  containerRow(c, t) {
    const isSelected = this.selected === c.id;
    const needsAttention = c.state !== "up" && c.state !== "stopped";
    const age = c.isRunning ? c.age : `${c.age} ago`;
    return v_flex().id(`c-${c.id}`).rounded(8).when(isSelected, (el) => el.bg(t.selected))
      .child(h_flex().id(`row-${c.id}`).px(8).py(6).gap(8).items_center().rounded(8).cursor_pointer()
        .when(!isSelected, (el) => el.hover((s) => s.bg(t.hover)))
        .on_click((_e, cx) => this.select(cx, c.id))
        .child(div().size(8).rounded(4).flex_none().bg(stateColor(c.state, t)))
        .child(div().flex_shrink(1).min_w(0).truncate().text_color(c.isRunning ? t.foreground : t.muted).child(c.title))
        .when(needsAttention, (el) => el.child(div().flex_none().text_size(11).text_color(stateColor(c.state, t)).child(c.state)))
        .child(h_flex().flex_1().min_w(0).gap(4).justify_end().children(c.hostPorts.slice(0, 3).map((p) => this.portChip(c.id, p, t))))
        .child(div().flex_none().w(52).text_size(11).text_color(t.muted).text_right().child(this.busy.has(c.id) ? "…" : age)))
      .when(isSelected, (el) => el.child(this.details(c, t)));
  }

  details(c, t) {
    const busy = this.busy.has(c.id);
    return v_flex().px(8).pb(8).gap(8)
      .child(h_flex().gap(6).items_center()
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.muted).child(c.image))
        .when(!busy && c.isRunning, (el) => el
          .child(this.button(`restart-${c.id}`, "Restart", (cx) => this.act(cx, "restart", [c.id]), t))
          .child(this.button(`stop-${c.id}`, "Stop", (cx) => this.act(cx, "stop", [c.id]), t, t.ansi1)))
        .when(!busy && !c.isRunning, (el) => el
          .child(this.button(`start-${c.id}`, "Start", (cx) => this.act(cx, "start", [c.id]), t, t.ansi2))))
      .child(v_flex().id(`logs-${c.id}`).h(260).px(10).py(8).rounded(6).bg(t.background).border_1().border_color(t.border)
        .font_family(settings().font_family ?? "JetBrains Mono").text_size(11)
        .overflow_y_scrollbar().track_scroll(this.logScroll)
        .when(!this.logs.length, (el) => el.child(div().text_color(t.muted).child("No log output yet.")))
        .children(this.logs.map((line) => div().text_color(lineColor(line, t)).child(line))))
      .child(h_flex().justify_end()
        .child(div().id(`follow-${c.id}`).text_size(11).text_color(t.muted).cursor_pointer().hover((s) => s.text_color(t.foreground))
          .on_click(() => run("pane.split", { direction: "down", argv: ["docker", "logs", "-f", "--tail", "200", c.name] }))
          .child("Follow logs in a terminal")));
  }

  fileSwitcher(t) {
    if (this.files.length < 2) {
      return div().text_size(11).text_color(t.muted).truncate().child(this.files[0].relative);
    }
    const collapsed = this.files.length > 4 && !this.showAllFiles;
    const shown = collapsed ? [this.fileIndex] : this.files.map((_, index) => index);
    const toggle = this.files.length > 4
      ? [div().id("files-toggle").px(6).py(2).text_size(11).text_color(t.muted).cursor_pointer()
          .hover((s) => s.text_color(t.foreground))
          .on_click((_e, cx) => { this.showAllFiles = !this.showAllFiles; cx.notify(); })
          .child(collapsed ? `${this.files.length - 1} more files` : "Show less")]
      : [];
    return h_flex().gap(4).flex_wrap().children([...shown.map((index) => this.files[index]).map((file) => {
      const index = this.files.indexOf(file);
      const isChosen = index === this.fileIndex;
      return div().id(`file-${index}`).px(6).py(2).rounded(4).text_size(11).cursor_pointer()
        .bg(isChosen ? t.selected : t.raised).text_color(isChosen ? t.foreground : t.muted)
        .hover((s) => s.text_color(t.foreground))
        .on_click((_e, cx) => { this.showAllFiles = false; this.chooseFile(cx, index); })
        .child(file.relative);
    }), ...toggle]);
  }

  serviceRow(service, container, t) {
    const state = container?.state ?? "missing";
    const isSelected = Boolean(container) && this.selected === container.id;
    const busyKey = `svc:${service.name}`;
    const isBusy = this.busy.has(busyKey) || (container && this.busy.has(container.id));
    const needsAttention = state !== "up" && state !== "stopped" && state !== "missing";
    const ports = container?.isRunning ? container.hostPorts : service.publishedPorts;
    const source = service.image ?? (service.buildContext ? `built from ${service.buildContext.replace(`${this.root}/`, "") || "."}` : "");
    const dot = state === "missing"
      ? div().size(8).rounded(4).flex_none().border_1().border_color(t.muted)
      : div().size(8).rounded(4).flex_none().bg(stateColor(state, t));
    const trailing = isBusy
      ? div().flex_none().w(52).text_size(11).text_color(t.muted).text_right().child("…")
      : container?.isRunning
        ? div().flex_none().w(52).text_size(11).text_color(t.muted).text_right().child(container.age)
        : this.button(`up-${service.name}`, "Up", (cx) => this.composeAct(cx, busyKey, ["up", "-d", service.name]), t, t.ansi2);
    return v_flex().id(`svc-${service.name}`).rounded(8).when(isSelected, (el) => el.bg(t.selected))
      .child(v_flex().id(`svc-row-${service.name}`).px(8).py(6).gap(2).rounded(8)
        .when(Boolean(container), (el) => el.cursor_pointer().on_click((_e, cx) => this.select(cx, container.id)))
        .when(Boolean(container) && !isSelected, (el) => el.hover((s) => s.bg(t.hover)))
        .child(h_flex().gap(8).items_center()
          .child(dot)
          .child(div().flex_shrink(1).min_w(0).truncate().text_color(container?.isRunning ? t.foreground : t.muted).child(service.name))
          .when(needsAttention, (el) => el.child(div().flex_none().text_size(11).text_color(stateColor(state, t)).child(state)))
          .child(h_flex().flex_1().min_w(0).gap(4).justify_end().children(ports.slice(0, 3).map((p) => this.portChip(service.name, p, t))))
          .child(trailing))
        .child(h_flex().pl(16).gap(8).text_size(11).text_color(t.muted)
          .child(div().flex_none().max_w(180).truncate().child(source))
          .when(service.dependsOn.length > 0, (el) => el.child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(`needs ${service.dependsOn.join(", ")}`)))))
      .when(isSelected, (el) => el.child(this.details(container, t)));
  }

  projectSection(rows, t) {
    const runningCount = rows.filter((r) => r.container?.isRunning).length;
    const anyRunning = runningCount > 0;
    const allRunning = runningCount === rows.length;
    const repoName = this.root.slice(this.root.lastIndexOf("/") + 1);
    return v_flex().mx(4).mt(10).p(6).gap(2).rounded(10).bg(t.surface).border_1().border_color(t.border)
      .child(v_flex().px(6).pt(4).pb(8).gap(6)
        .child(h_flex().gap(10).items_center()
          .child(div().flex_1().min_w(0).truncate().text_size(14).font_bold().text_color(t.foreground).child(repoName))
          .child(this.healthStrip(rows.map((r) => ({ state: r.container?.state ?? "missing" })), t))
          .child(div().flex_none().text_size(11).text_color(t.muted).child(`${runningCount}/${rows.length}`))
          .when(this.busy.has("project"), (el) => el.child(div().text_size(11).text_color(t.muted).child("Working…")))
          .when(!this.busy.has("project") && !allRunning, (el) => el.child(
            this.button("project-up", "Up all", (cx) => this.composeAct(cx, "project", ["up", "-d"]), t, t.ansi2)))
          .when(!this.busy.has("project") && anyRunning, (el) => el.child(
            this.button("project-stop", "Stop all", (cx) => this.composeAct(cx, "project", ["stop"]), t))))
        .child(this.fileSwitcher(t)))
      .when(Boolean(this.composeError), (el) => el.child(div().px(6).pb(4).text_size(11).text_color(t.ansi1).child(this.composeError)))
      .children(rows.map(({ service, container }) => this.serviceRow(service, container, t)));
  }

  render() {
    if (props()?.button) return this.toggleButton();
    const t = theme();
    const projectRows = this.compose?.services.map((service) => ({ service, container: this.serviceContainer(service) })) ?? [];
    const projectIds = new Set(projectRows.map((r) => r.container?.id).filter(Boolean));
    const others = this.containers.filter((c) => !projectIds.has(c.id));
    const runningCount = this.containers.filter((c) => c.isRunning).length;
    const hiddenCount = others.filter((c) => c.state === "stopped").length;
    const visible = this.showStopped ? others : others.filter((c) => c.state !== "stopped");
    const visibleIds = new Set(visible.map((c) => c.id));
    const shownStacks = stacks(others).filter((s) => s.list.some((c) => visibleIds.has(c.id)));
    const hasProject = projectRows.length > 0;
    const emptyText = others.length
      ? "Nothing running. Show stopped containers to start a stack."
      : "No containers yet. Anything you run with Docker shows up here.";
    return v_flex().size_full().min_h(0).bg(t.chrome).text_size(12.5)
      .child(h_flex().h(40).px(14).gap(8).flex_none().items_center().border_b(1).border_color(t.border)
        .child(div().text_size(13).font_bold().text_color(t.foreground).child("Containers"))
        .child(div().flex_1().text_size(11.5).text_color(t.muted).child(this.loaded ? `${runningCount} running` : ""))
        .when(hiddenCount > 0, (el) => el.child(div().id("show-stopped").text_size(11).text_color(t.muted).cursor_pointer()
          .hover((s) => s.text_color(t.foreground))
          .on_click((_e, cx) => { this.showStopped = !this.showStopped; cx.notify(); })
          .child(this.showStopped ? "Hide stopped" : `Show ${hiddenCount} stopped`))))
      .when(Boolean(this.error), (el) => el.child(div().mx(10).mt(10).px(10).py(8).rounded(6).bg(t.raised)
        .text_size(11.5).text_color(t.ansi1).child(this.error)))
      .child(v_flex().id("docker-list").flex_1().min_h(0).px(6).pb(12).overflow_y_scrollbar()
        .when(hasProject, (el) => el.child(this.projectSection(projectRows, t)))
        .when(hasProject && shownStacks.length > 0, (el) => el.child(
          div().px(8).pt(18).text_size(11.5).text_color(t.muted).child("Other containers")))
        .when(this.loaded && !hasProject && !shownStacks.length && !this.error, (el) => el.child(div().p(14).text_color(t.muted).child(emptyText)))
        .children(shownStacks.flatMap((stack) => [
          this.stackHeader(stack, t),
          ...stack.list.filter((c) => visibleIds.has(c.id)).map((c) => this.containerRow(c, t)),
        ])));
  }
}
