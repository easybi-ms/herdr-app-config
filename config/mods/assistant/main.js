import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { exec, home, readTextFile, writeTextFile, watchFolder, nextCommand, theme, run, layout, props, shared, setShared } from "herdr";

const ASSISTANT = `${home()}/.config/herdr/plugins/local/assistant`;
const TODO_FILE = `${ASSISTANT}/TODO.md`;
const AGENDA = ["-sd", "-b", "", "-ps", "|\t|", "-iep", "datetime,title", "-po", "datetime,title",
  "-tf", "%H:%M", "eventsToday+1"];
const TODO_LINE = /^- \[( |x)\] (.*)$/;
const DUE_SUFFIX = /\s*\(due (\d{4})-(\d{2})-(\d{2})\)$/;
const PERSONAL_CALENDARS = new Set(["Home", "Birthdays"]);
const CALENDAR_SUFFIX = /\s\(([^()]+)\)$/;
const TIME_RANGE = /^(\d{2}):(\d{2}) - (\d{2}):(\d{2})$/;
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const TIME_COLUMN = 40;
const DAY_MS = 86400000;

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
  return Boolean(panel) && !panel.hidden && find(layout(), "panel-body")?.active === "assistant";
}

const pad = (n) => String(n).padStart(2, "0");
const clock = (minutes) => `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;

function minutesNow() {
  const now = new Date();
  return now.getHours() * 60 + now.getMinutes();
}

function duration(minutes) {
  if (minutes < 60) return `${minutes} min`;
  const rest = minutes % 60;
  return rest ? `${Math.floor(minutes / 60)} h ${rest} min` : `${minutes / 60} h`;
}

function parseAgenda(stdout) {
  const days = [];
  for (const line of stdout.split("\n")) {
    if (!line.trim() || /^-+$/.test(line)) continue;
    const isDayHeading = !line.includes("\t") && line.endsWith(":");
    if (isDayHeading) { days.push({ label: line.slice(0, -1), events: [] }); continue; }
    if (!days.length) days.push({ label: "today", events: [] });
    const [when, labelled] = line.includes("\t") ? line.split("\t") : [null, line];
    const calendar = labelled.match(CALENDAR_SUFFIX)?.[1];
    const title = labelled.replace(CALENDAR_SUFFIX, "");
    const isPersonal = PERSONAL_CALENDARS.has(calendar) || /^Holidays in /.test(calendar ?? "");
    const range = when?.match(TIME_RANGE);
    days.at(-1).events.push(range
      ? { title, isPersonal, start: +range[1] * 60 + +range[2], end: +range[3] * 60 + +range[4] }
      : { title, isPersonal, allDay: true });
  }
  return { today: days.find((d) => d.label === "today")?.events ?? [], tomorrow: days.find((d) => d.label === "tomorrow")?.events ?? [] };
}

function dueLabel(year, month, day) {
  const midnight = new Date(); midnight.setHours(0, 0, 0, 0);
  const due = new Date(+year, +month - 1, +day);
  const daysAway = Math.round((due.getTime() - midnight.getTime()) / DAY_MS);
  if (daysAway < 0) return { text: "Overdue", tone: "blocked" };
  if (daysAway === 0) return { text: "Today", tone: "accent" };
  if (daysAway === 1) return { text: "Tomorrow", tone: "muted" };
  if (daysAway < 7) return { text: WEEKDAYS[due.getDay()].slice(0, 3), tone: "muted" };
  return { text: `${due.getDate()} ${MONTHS[due.getMonth()].slice(0, 3)}`, tone: "muted" };
}

export default class Assistant extends View {
  init(_props, cx) {
    if (props()?.button) return;
    this.agenda = { today: [], tomorrow: [] };
    this.agendaError = null;
    this.todoText = "";
    this.typing = false;
    this.input = InputState.new({ placeholder: "Add a todo, Enter to save" });
    this.input.on("submit", (_e, cx) => this.addTodo(cx));
    this.input.on("focus", (_e, cx) => { this.typing = true; cx.notify(); });
    this.input.on("blur", (_e, cx) => { this.typing = false; cx.notify(); });
    this.refreshAgenda(cx);
    cx.timer.every(60000, (cx) => { if (panelOpen()) this.refreshAgenda(cx); });
    cx.spawn(async (cx) => {
      for (;;) {
        if ((await nextCommand()) !== "resync") continue;
        this.resync(cx);
      }
    });
    cx.spawn(async (cx) => {
      for (;;) {
        await this.loadTodos(cx);
        await watchFolder(ASSISTANT);
      }
    });
  }

  toggleButton() {
    const t = theme();
    const open = panelOpen();
    return h_flex().size_full().items_center().justify_center()
      .child(h_flex().id("assistant-toggle").h(28).px(10).gap(6).items_center().rounded(7).text_size(12.5).cursor_pointer()
        .text_color(open ? t.foreground : t.muted).when(open, (el) => el.bg(t.selected))
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click(() => {
          if (open) return run("layout.hide", { id: "panel" });
          const enabled = shared("workspace.panels") ?? ["files", "changes"];
          if (!enabled.includes("assistant")) setShared("workspace.panels", [...enabled, "assistant"]);
          run("layout.select", { stack: "panel-body", child: "assistant" });
          run("layout.show", { id: "panel" });
        })
        .child(svg("mods/assistant/sparkle.svg").size(15).flex_none().text_color(t.ansi5))
        .child(div().child("Assistant")));
  }

  resync(cx) {
    this.refreshAgenda(cx);
    cx.spawn(async (cx) => this.loadTodos(cx));
  }

  refreshAgenda(cx) {
    if (this.syncing) return;
    this.syncing = true;
    cx.notify();
    cx.spawn(async (cx) => {
      const result = await exec(`${ASSISTANT}/bin/agenda`, AGENDA).catch((e) => ({ code: 1, stdout: "", stderr: String(e) }));
      const calendarBlocked = result.code !== 0 || /No calendars/.test(result.stdout);
      this.agendaError = calendarBlocked ? (result.stderr || result.stdout).trim() || "Calendar didn't answer." : null;
      if (!calendarBlocked) this.agenda = parseAgenda(result.stdout);
      this.syncedAt = minutesNow();
      this.syncing = false;
      cx.notify();
    });
  }

  async loadTodos(cx) {
    const text = (await readTextFile(TODO_FILE)) ?? "";
    if (text === this.todoText) return;
    this.todoText = text;
    cx.notify();
  }

  todos() {
    return this.todoText.split("\n").flatMap((line, index) => {
      const match = line.match(TODO_LINE);
      if (!match) return [];
      const raw = match[2];
      const due = raw.match(DUE_SUFFIX);
      return [{ index, raw, isDone: match[1] === "x", title: raw.replace(DUE_SUFFIX, ""), due: due ? dueLabel(due[1], due[2], due[3]) : null }];
    });
  }

  saveTodos(nextText, cx) {
    const previous = this.todoText;
    this.todoText = nextText;
    cx.notify();
    cx.spawn(async (cx) => {
      // Rejects when Claude edited TODO.md meanwhile; reload instead of overwriting its change.
      await writeTextFile(TODO_FILE, nextText, previous).catch(() => this.loadTodos(cx));
    });
  }

  addTodo(cx) {
    const title = this.input.value().trim();
    if (!title) return;
    this.input.set_value("");
    const base = this.todoText || "# Todos\n\n";
    this.saveTodos(`${base.replace(/\n*$/, "\n")}- [ ] ${title}\n`, cx);
  }

  toggleTodo(todo, cx) {
    const lines = this.todoText.split("\n");
    lines[todo.index] = `- [${todo.isDone ? " " : "x"}] ${todo.raw}`;
    this.saveTodos(lines.join("\n"), cx);
  }

  clearDone(cx) {
    const remaining = this.todoText.split("\n").filter((line) => !line.startsWith("- [x] "));
    this.saveTodos(remaining.join("\n"), cx);
  }

  draftTimesheet() {
    run("terminal.open", { argv: [`${ASSISTANT}/bin/timesheet`], folder: `${ASSISTANT}/timesheet`, place: "right", name: "timesheet" });
  }

  askClaude() {
    run("terminal.open", { argv: [`${ASSISTANT}/bin/assistant`], folder: ASSISTANT, place: "right", name: "assistant" });
  }

  nextUp(now) {
    const timedToday = this.agenda.today.filter((e) => !e.allDay);
    const current = timedToday.find((e) => e.start <= now && now < e.end);
    if (current) return { lead: `Now, ends in ${duration(current.end - now)}`, event: current };
    const upcoming = timedToday.find((e) => e.start > now);
    if (upcoming) return { lead: `Next in ${duration(upcoming.start - now)}`, event: upcoming };
    const tomorrow = this.agenda.tomorrow.find((e) => !e.allDay);
    if (tomorrow) return { lead: `Tomorrow at ${clock(tomorrow.start)}`, event: tomorrow };
    return null;
  }

  render(cx) {
    if (props()?.button) return this.toggleButton();
    const t = theme();
    const today = new Date();
    const now = minutesNow();
    const todos = this.todos();
    const openCount = todos.filter((todo) => !todo.isDone).length;
    const next = this.nextUp(now);

    const timeCell = (text, color) =>
      div().w(TIME_COLUMN).flex_none().text_right().text_size(11.5).text_color(color).child(text);

    const eventRow = (id, event, state) => {
      const isPast = state === "past", isCurrent = state === "current";
      return h_flex().id(id).h(26).flex_none().gap(10).items_center()
        .child(timeCell(event.allDay ? "" : clock(event.start), isPast ? t.dim : t.muted))
        .child(div().w(2).h_full().flex_none().bg(isCurrent ? t.accent : t.border))
        .child(div().flex_1().min_w(0).truncate()
          .text_color(isPast ? t.dim : t.foreground)
          .when(isCurrent, (el) => el.font_medium())
          .when(Boolean(event.allDay), (el) => el.text_color(t.muted))
          .child(event.allDay ? `${event.title}, all day` : event.title));
    };

    const nowLine = () =>
      h_flex().id("now-line").h(16).flex_none().gap(10).items_center()
        .child(timeCell(clock(now), t.accent))
        .child(div().flex_1().h(1).bg(t.accent));

    const timeline = (events, idPrefix) => {
      const timed = events.filter((e) => !e.allDay);
      const nowFallsInside = timed.length > 0 && timed[0].start <= now && now < Math.max(...timed.map((e) => e.end));
      let nowPlaced = !nowFallsInside;
      const rows = [];
      events.forEach((event, i) => {
        if (event.allDay) { rows.push(eventRow(`${idPrefix}-${i}`, event, "upcoming")); return; }
        if (!nowPlaced && event.start > now) { rows.push(nowLine()); nowPlaced = true; }
        const state = event.end <= now ? "past" : event.start <= now ? "current" : "upcoming";
        rows.push(eventRow(`${idPrefix}-${i}`, event, state));
      });
      return rows;
    };

    const todayGroups = [
      { label: "Work", id: "work", events: this.agenda.today.filter((e) => !e.isPersonal) },
      { label: "Personal", id: "personal", events: this.agenda.today.filter((e) => e.isPersonal) },
    ].filter((group) => group.events.length > 0);

    const quietNote = (text) => div().pl(TIME_COLUMN + 12).py(4).text_size(12).text_color(t.muted).child(text);

    const hero = next
      ? v_flex().gap(3).px(16).pt(18).pb(16)
          .child(div().text_size(12).text_color(t.accent).child(next.lead))
          .child(div().text_size(19).font_semibold().line_height(1.25).text_color(t.foreground).child(next.event.title))
          .child(div().text_size(12).text_color(t.muted).child(`${clock(next.event.start)} to ${clock(next.event.end)}`))
      : v_flex().gap(3).px(16).pt(18).pb(16)
          .child(div().text_size(19).font_semibold().text_color(t.foreground).child("Nothing else on the calendar"))
          .child(div().text_size(12).text_color(t.muted).child("Today and tomorrow are free from here."));

    const todoRow = (todo) =>
      h_flex().id(`todo-${todo.index}`).h(28).flex_none().mx(8).px(8).gap(10).items_center().rounded(6).cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => this.toggleTodo(todo, cx))
        .child(div().w(16).h(16).flex().flex_none().items_center().justify_center().rounded(8).border_1()
          .border_color(todo.isDone ? t.ansi2 : t.muted)
          .when(todo.isDone, (el) => el.bg(t.ansi2)
            .child(svg("mods/assistant/check.svg").size(11).flex_none().text_color(t.background))))
        .child(div().flex_1().min_w(0).truncate()
          .text_color(todo.isDone ? t.dim : t.foreground)
          .when(todo.isDone, (el) => el.line_through())
          .child(todo.title))
        .when(Boolean(todo.due) && !todo.isDone, (el) => el.child(div().flex_none().text_size(11.5).text_color(t[todo.due.tone]).child(todo.due.text)));

    const sectionHeading = (label, detail) =>
      h_flex().px(16).pt(18).pb(6).gap(6).items_baseline()
        .child(div().text_size(12.5).font_semibold().text_color(t.foreground).child(label))
        .when(detail != null, (el) => el.child(div().text_size(12).text_color(t.muted).child(detail)));

    return v_flex().size_full().bg(t.chrome).text_size(13).text_color(t.foreground)
      .child(h_flex().h(44).flex_none().pl(16).pr(10).gap(8).items_center().border_b(1).border_color(t.border)
        .child(div().flex_1().min_w(0).truncate().font_semibold()
          .child(`${WEEKDAYS[today.getDay()]} ${today.getDate()} ${MONTHS[today.getMonth()]}`))
        .when(this.syncedAt != null, (el) => el.child(div().flex_none().text_size(11.5).text_color(t.dim).child(`Synced ${clock(this.syncedAt)}`)))
        .child(div().id("assistant-refresh").w(26).h(26).flex().flex_none().items_center().justify_center().rounded(6)
          .text_color(t.muted).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
          .tooltip("Refresh calendar (⌘⇧R)")
          .on_click((_e, cx) => this.resync(cx))
          .child(svg("mods/assistant/refresh.svg").size(14).flex_none().text_color(this.syncing ? t.foreground : t.muted)
            .when(this.syncing, (el) => el.spin(900))))
        .child(div().id("assistant-ask").h(26).px(10).flex().flex_none().items_center().rounded(6).text_size(12).font_medium()
          .bg(t.solid).text_color(t.solid_foreground).cursor_pointer().hover((s) => s.opacity(0.88))
          .on_click(() => this.askClaude()).child("Ask Claude")))
      .child(v_flex().id("assistant-body").flex_1().min_h(0).overflow_y_scrollbar().pb(16)
        .when(Boolean(this.agendaError), (el) => el.child(v_flex().gap(3).px(16).pt(18).pb(8)
          .child(div().font_semibold().child("Calendar unavailable"))
          .child(div().text_size(12).text_color(t.muted).child(this.agendaError))))
        .when(!this.agendaError, (el) => el
          .child(hero)
          .when(this.agenda.today.length === 0, (el) => el.child(quietNote("No events today")))
          .children(todayGroups.flatMap((group) => [
            h_flex().items_baseline().pr(16)
              .child(sectionHeading(group.label, String(group.events.length)))
              .child(div().flex_1())
              .when(group.id === "work", (el) => el.child(div().id("assistant-timesheet").text_size(12).text_color(t.muted).cursor_pointer()
                .hover((s) => s.text_color(t.foreground)).on_click(() => this.draftTimesheet()).child("Draft timesheet"))),
            v_flex().px(6).children(timeline(group.events, `today-${group.id}`)),
          ]))
          .when(this.agenda.tomorrow.length > 0, (el) => el
            .child(sectionHeading("Tomorrow"))
            .child(v_flex().px(6).children(this.agenda.tomorrow.map((event, i) =>
              eventRow(`tomorrow-${i}`, { ...event, title: event.isPersonal ? event.title : `${event.title}, work` }, "upcoming"))))))
        .child(h_flex().items_baseline().pr(16)
          .child(sectionHeading("To do", openCount ? String(openCount) : null))
          .child(div().flex_1())
          .when(todos.some((todo) => todo.isDone), (el) => el.child(div().id("assistant-clear").text_size(12).text_color(t.muted).cursor_pointer()
            .hover((s) => s.text_color(t.foreground)).on_click((_e, cx) => this.clearDone(cx)).child("Clear done"))))
        .when(todos.length === 0, (el) => el.child(div().px(16).py(4).text_size(12).text_color(t.muted).child("Nothing to do. Add one below.")))
        .children(todos.map(todoRow)))
      .child(div().flex_none().p(10).border_t(1).border_color(t.border)
        .child(div().id("assistant-input").h(34).px(10).flex().items_center().rounded(8).bg(t.background).border_1()
          .border_color(this.typing ? t.accent : t.border)
          .cursor_text().on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .child(Input.new(this.input).h_full().text_size(12.5).text_color(t.foreground))));
  }
}
