import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { exec, home, readTextFile, writeTextFile, watchFolder, nextCommand, theme, run, layout, props, shared, setShared, focused, spaces, openOverlay, closeOverlay } from "herdr";

const MOD = `${home()}/.config/herdr-app/mods/jira`;
const CONFIG_FILE = `${MOD}/config.json`;
const JIRA_GET = `${MOD}/bin/jira-get`;
const JIRA_ICON = `${MOD}/bin/jira-icon`;
const KEYCHAIN_SERVICE = "herdr-jira";
const WEEKDAY_LETTERS = ["S", "M", "T", "W", "T", "F", "S"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const PHASES = {
  todo: { label: "To do", tone: "idle" },
  progress: { label: "In progress", tone: "working" },
  deploy: { label: "Deploy to QA", tone: "ansi4" },
  qa: { label: "In QA", tone: "ansi5" },
  done: { label: "Done", tone: "ansi2" },
};
const LEGEND_ORDER = ["todo", "progress", "deploy", "qa", "done"];
const SECTION_ORDER = ["progress", "deploy", "qa", "todo", "done"];
const DEPLOY_TO_QA = /deploy to qa/i;
const PAST_DEPLOY_TO_QA = /\bqa\b|validation|acceptance|stage|production/i;
const CODE_REVIEW = /code ?review/i;
const inCodeReview = (issue) => CODE_REVIEW.test(issue.status);
const REVIEW_LINK = /https?:\/\/[^\s"<>\\]+?\/(?:-\/merge_requests|pull|pull-requests)\/\d+/g;

// GitLab isn't connected to Jira here, so merge requests only show up as links people paste.
function reviewLinksFrom(fields) {
  const urls = new Set(JSON.stringify([fields.description, fields.comment?.comments?.map((comment) => comment.body)]).match(REVIEW_LINK) ?? []);
  return [...urls].map((url) => {
    const [, repo, number] = url.match(/\/([^/]+)\/(?:-\/)?(?:merge_requests|pull|pull-requests)\/(\d+)$/);
    const sign = url.includes("/merge_requests/") ? "!" : "#";
    return { url, repo, ref: `${sign}${number}`, label: `${repo}${sign}${number}` };
  });
}

function boardColumnsFrom(configuration) {
  const columns = configuration.columnConfig?.columns ?? [];
  const columnOf = {};
  columns.forEach((column, index) => column.statuses.forEach((status) => { columnOf[status.id] = index; }));
  return { columnOf, deployIndex: columns.findIndex((column) => DEPLOY_TO_QA.test(column.name)) };
}

function phaseOf(issue, board) {
  if (issue.category === "done") return "done";
  if (issue.category === "new") return "todo";
  const column = board?.columnOf[issue.statusId];
  if (board && board.deployIndex >= 0 && column != null) {
    if (column < board.deployIndex) return "progress";
    return column === board.deployIndex ? "deploy" : "qa";
  }
  if (DEPLOY_TO_QA.test(issue.status)) return "deploy";
  return PAST_DEPLOY_TO_QA.test(issue.status) ? "qa" : "progress";
}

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
  return Boolean(panel) && !panel.hidden && find(layout(), "panel-body")?.active === "jira";
}

const pad = (n) => String(n).padStart(2, "0");
const tilde = (path) => path.replace(home(), "~");
const shortDate = (date) => `${MONTHS[date.getMonth()]} ${date.getDate()}`;
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

function startOfDay(date) {
  const midnight = new Date(date);
  midnight.setHours(0, 0, 0, 0);
  return midnight;
}

function focusedFolders() {
  const focus = focused();
  const spaceFolder = spaces().find((space) => space.id === focus?.space)?.folder || null;
  return { cwd: focus?.cwd ?? null, spaceFolder };
}

function linkFor(path, projects) {
  if (!path) return null;
  const matches = Object.keys(projects ?? {}).filter((folder) => path === folder || path.startsWith(`${folder}/`));
  const closest = matches.sort((a, b) => b.length - a.length)[0];
  if (!closest) return null;
  const entry = projects[closest];
  return typeof entry === "string"
    ? { folder: closest, key: entry, sprintId: null }
    : { folder: closest, key: entry.key, sprintId: entry.sprint ?? null };
}

const linkId = (link) => `${link.key}#${link.sprintId ?? "active"}`;
const NO_SPRINT = "none";
const sprintClause = (sprintId) => {
  if (sprintId === NO_SPRINT) return "statusCategory != Done";
  return sprintId ? `sprint = ${sprintId}` : "sprint in openSprints()";
};

const PROJECTS_CACHE = "jira.projects";
const PICKER_SIZE = { width: 340, height: 420 };
const PICKER_LIST_HEIGHT = 300;

function matchesQuery(item, query) {
  const needle = query.trim().toLowerCase();
  return !needle || item.searchText.toLowerCase().includes(needle);
}

function fieldIdsFrom(fields) {
  const sprint = fields.find((f) => f.schema?.custom?.endsWith(":gh-sprint"))?.id ?? null;
  const points = fields
    .filter((f) => f.name === "Story Points" || f.schema?.custom?.endsWith(":jsw-story-points"))
    .map((f) => f.id);
  return { sprint, points };
}

const teamJql = (link) =>
  `project = "${link.key}" AND ${sprintClause(link.sprintId)} AND assignee is not EMPTY AND assignee != currentUser() ORDER BY status, rank`;

const unassignedJql = (link) =>
  `project = "${link.key}" AND ${sprintClause(link.sprintId)} AND assignee is EMPTY AND statusCategory != Done ORDER BY rank`;

function sprintDays(sprint) {
  if (!sprint?.startDate || !sprint?.endDate) return [];
  const end = new Date(sprint.endDate);
  const today = startOfDay(new Date()).getTime();
  const days = [];
  for (let day = startOfDay(sprint.startDate); day < end; day.setDate(day.getDate() + 1)) {
    const time = day.getTime();
    days.push({
      letter: WEEKDAY_LETTERS[day.getDay()],
      isWeekend: day.getDay() === 0 || day.getDay() === 6,
      when: time < today ? "past" : time === today ? "today" : "future",
    });
  }
  return days;
}

function timeLeft(sprint) {
  const startsLater = sprint.startDate && new Date(sprint.startDate).getTime() > Date.now();
  if (startsLater) return `Starts ${shortDate(new Date(sprint.startDate))}`;
  if (!sprint.endDate) return "Not started";
  if (new Date(sprint.endDate).getTime() < Date.now()) return "Sprint ended";
  const daysLeft = sprintDays(sprint).filter((day) => day.when !== "past" && !day.isWeekend).length;
  if (daysLeft <= 1) return "Last day";
  return `${daysLeft} days left`;
}

export default class Jira extends View {
  init(_props, cx) {
    if (props()?.button) return;
    if (props()?.picker) return this.initPicker(cx);
    this.config = null;
    this.issues = [];
    this.sprint = null;
    this.projectBoardIds = {};
    this.fieldIds = null;
    this.error = null;
    this.loadedLink = undefined;
    this.editing = false;
    this.unassigned = [];
    this.team = [];
    this.boards = {};
    this.board = null;
    this.iconPaths = {};
    this.openSections = {};
    for (const name of ["unassigned", "team"]) {
      try { this.openSections[name] = localStorage.getItem(`${name}Open`) === "true"; } catch { this.openSections[name] = false; }
    }
    this.siteInput = InputState.new({ placeholder: "https://your-org.atlassian.net" });
    this.emailInput = InputState.new({ placeholder: "you@company.com" });
    this.tokenInput = InputState.new({ placeholder: "API token (empty: Keychain, else ~/.atlassian-token)" });
    this.tokenInput.set_masked(true);
    for (const input of [this.siteInput, this.emailInput, this.tokenInput]) input.on("submit", (_e, cx) => this.saveSettings(cx));
    cx.timer.every(300000, (cx) => { if (panelOpen()) this.refresh(cx, this.target); });
    cx.spawn(async (cx) => {
      for (;;) {
        if ((await nextCommand()) === "resync") this.refresh(cx, this.target);
      }
    });
    cx.spawn(async (cx) => {
      for (;;) {
        await this.loadConfig(cx);
        await watchFolder(MOD);
      }
    });
  }

  toggleButton() {
    const t = theme();
    const open = panelOpen();
    return h_flex().size_full().items_center().justify_center()
      .child(h_flex().id("jira-toggle").h(28).px(10).gap(6).items_center().rounded(7).text_size(12.5).cursor_pointer()
        .text_color(open ? t.foreground : t.muted).when(open, (el) => el.bg(t.selected))
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click(() => {
          if (open) return run("layout.hide", { id: "panel" });
          const enabled = shared("workspace.panels") ?? ["files", "changes"];
          if (!enabled.includes("jira")) setShared("workspace.panels", [...enabled, "jira"]);
          run("layout.select", { stack: "panel-body", child: "jira" });
          run("layout.show", { id: "panel" });
        })
        .child(svg("mods/jira/jira.svg").size(14).flex_none().text_color(t.accent))
        .child(div().child("Jira")));
  }

  get isConfigured() {
    return Boolean(this.config?.site && this.config?.email);
  }

  async loadConfig(cx) {
    const text = (await readTextFile(CONFIG_FILE)) ?? "";
    if (text === this.configText) return;
    this.configText = text;
    try {
      this.config = { site: "", email: "", projects: {}, ...JSON.parse(text || "{}") };
      this.configError = null;
    } catch (e) {
      this.config = null;
      this.configError = `config.json: ${e.message}`;
    }
    this.siteInput.set_value(this.config?.site ?? "");
    this.emailInput.set_value(this.config?.email ?? "");
    if (this.config && !this.isConfigured) this.editing = true;
    this.fieldIds = null;
    this.loadedLink = undefined;
    cx.notify();
  }

  writeConfig(nextConfig, cx) {
    const previous = this.configText ?? null;
    const text = `${JSON.stringify(nextConfig, null, 2)}\n`;
    this.config = nextConfig;
    this.configText = text;
    this.loadedLink = undefined;
    cx.notify();
    cx.spawn(async (cx) => {
      await writeTextFile(CONFIG_FILE, text, previous).catch(() => { this.configText = null; return this.loadConfig(cx); });
    });
  }

  saveSettings(cx) {
    const site = this.siteInput.value().trim().replace(/\/+$/, "");
    const email = this.emailInput.value().trim();
    const token = this.tokenInput.value().trim();
    if (!site || !email) { this.settingsError = "Enter both the Jira site and your email."; cx.notify(); return; }
    this.settingsError = null;
    this.tokenInput.set_value("");
    this.editing = false;
    this.fieldIds = null;
    this.writeConfig({ ...this.config, site, email }, cx);
    if (!token) return;
    cx.spawn(async (cx) => {
      // The token sits in `security`'s argv for a moment: exec offers no stdin to pipe it through.
      const saved = await exec("/usr/bin/security", ["add-generic-password", "-U", "-s", KEYCHAIN_SERVICE, "-a", home().split("/").pop(), "-w", token])
        .catch((e) => ({ code: 1, stderr: String(e) }));
      if (saved.code !== 0) { this.editing = true; this.settingsError = `Keychain refused the token: ${saved.stderr.trim()}`; }
      this.loadedLink = undefined;
      cx.notify();
    });
  }

  openPicker(kind, link) {
    openOverlay({ mod: "jira", kind: "popup", ...PICKER_SIZE, props: { picker: kind, ...link } });
  }

  initPicker(cx) {
    this.query = "";
    this.highlight = 0;
    this.sprints = null;
    this.search = InputState.new({ placeholder: props().picker === "sprint" ? "Search sprints" : "Search projects" });
    this.search.on("change", (_e, cx) => { this.query = this.search.value(); this.highlight = 0; cx.notify(); });
    this.search.on("submit", (_e, cx) => this.pick(this.pickerItems()[this.highlight], cx));
    this.search.focus();
    cx.timer.after(600, () => this.search.focus());
    cx.spawn(async (cx) => {
      this.configText = (await readTextFile(CONFIG_FILE)) ?? "{}";
      this.config = { projects: {}, ...JSON.parse(this.configText) };
      if (props().picker === "sprint") this.loadSprints(cx);
      else if (shared(PROJECTS_CACHE)?.site !== this.config.site) this.resyncProjects(cx);
      cx.notify();
    });
  }

  resyncPicker(cx) {
    if (props().picker === "sprint") this.loadSprints(cx);
    else this.resyncProjects(cx);
  }

  resyncProjects(cx) {
    if (this.pickerSyncing) return;
    this.pickerSyncing = true;
    this.pickerError = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const list = [];
        for (let startAt = 0; ; startAt = list.length) {
          const page = await this.jira("/rest/api/3/project/search", { startAt, maxResults: 100, orderBy: "key" });
          list.push(...page.values.map((project) => ({ key: project.key, name: project.name })));
          if (page.isLast || page.values.length === 0) break;
        }
        setShared(PROJECTS_CACHE, { site: this.config.site, syncedAt: new Date().toISOString(), list });
      } catch (failure) {
        this.pickerError = failure?.detail ?? String(failure);
      }
      this.pickerSyncing = false;
      cx.notify();
    });
  }

  loadSprints(cx) {
    if (this.pickerSyncing) return;
    this.pickerSyncing = true;
    this.pickerError = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const boards = await this.jira("/rest/agile/1.0/board", { projectKeyOrId: props().key, type: "scrum", maxResults: 50 });
        const perBoard = await Promise.all(boards.values.map(async (board) => {
          const page = await this.jira(`/rest/agile/1.0/board/${board.id}/sprint`, { state: "active,future", maxResults: 50 });
          return page.values.map((sprint) => ({ ...sprint, boardName: board.name }));
        }));
        const byId = new Map(perBoard.flat().map((sprint) => [sprint.id, sprint]));
        const stateOrder = { active: 0, future: 1 };
        this.sprints = [...byId.values()].sort((a, b) =>
          stateOrder[a.state] - stateOrder[b.state] || (a.startDate ?? "~").localeCompare(b.startDate ?? "~"));
        this.sprintsFetchedAt = new Date();
      } catch (failure) {
        this.pickerError = failure?.detail ?? String(failure);
      }
      this.pickerSyncing = false;
      cx.notify();
    });
  }

  pickerItems() {
    if (props().picker === "sprint") {
      const sprintDetail = (sprint) => {
        const dates = sprint.startDate && sprint.endDate
          ? `${shortDate(new Date(sprint.startDate))} to ${shortDate(new Date(sprint.endDate))}`
          : "No dates yet";
        return `${sprint.state === "active" ? "Active" : "Future"}, ${dates}, ${sprint.boardName}`;
      };
      const followActive = { id: null, label: "Follow active sprint", detail: "Whatever sprint is open now", searchText: "follow active sprint" };
      const noSprint = { id: NO_SPRINT, label: "No sprint", detail: `Your open tickets in ${props().key}, in a sprint or not`, searchText: "no sprint my open tickets backlog" };
      const sprints = (this.sprints ?? []).map((sprint) => ({
        id: sprint.id, label: sprint.name, detail: sprintDetail(sprint), searchText: `${sprint.name} ${sprint.boardName}`,
      }));
      return [followActive, noSprint, ...sprints].filter((item) => matchesQuery(item, this.query));
    }
    const cache = shared(PROJECTS_CACHE);
    const projects = cache?.site === this.config?.site ? cache.list : [];
    return projects
      .map((project) => ({ id: project.key, label: project.key, detail: project.name, searchText: `${project.key} ${project.name}` }))
      .filter((item) => matchesQuery(item, this.query));
  }

  pick(item, cx) {
    const { folder, overlay, key, picker } = props();
    if (!item || !folder) return;
    const entry = picker === "sprint"
      ? (item.id == null ? key : { key, sprint: item.id })
      : item.id;
    // Closing the overlay ends this view and its tasks, so the write has to finish first.
    cx.spawn(async (cx) => {
      try {
        const latestText = (await readTextFile(CONFIG_FILE)) ?? "{}";
        const latest = { projects: {}, ...JSON.parse(latestText) };
        const next = { ...latest, projects: { ...latest.projects, [folder]: entry } };
        await writeTextFile(CONFIG_FILE, `${JSON.stringify(next, null, 2)}\n`, latestText);
        closeOverlay(overlay);
      } catch (failure) {
        this.pickerError = `Couldn't save ${item.label}: ${failure?.message ?? failure}`;
        cx.notify();
      }
    });
  }

  movePickerHighlight(step, cx) {
    const count = this.pickerItems().length;
    if (count === 0) return;
    this.highlight = (this.highlight + step + count) % count;
    cx.notify();
  }

  renderPicker() {
    const t = theme();
    const { overlay, folder, picker, key, sprintId } = props();
    const isSprintPicker = picker === "sprint";
    const items = this.pickerItems();
    const currentId = isSprintPicker ? (sprintId ?? null) : key;
    const cache = shared(PROJECTS_CACHE);
    const syncedOn = isSprintPicker ? this.sprintsFetchedAt : cache?.syncedAt ? new Date(cache.syncedAt) : null;
    const loadedCount = isSprintPicker ? (this.sprints?.length ?? 0) : (cache?.list.length ?? 0);
    const status = this.pickerSyncing
      ? `Syncing ${isSprintPicker ? "sprints" : "projects"} with Jira…`
      : syncedOn ? `${plural(loadedCount, isSprintPicker ? "open sprint" : "project")}, synced ${shortDate(syncedOn)}` : "Not synced yet";

    const itemRow = (item, index) => {
      const isHighlighted = index === this.highlight;
      const isCurrent = item.id === currentId;
      return h_flex().id(`pick-${item.id ?? "active"}`).flex_none().px(8).gap(10).items_center().rounded(6).cursor_pointer()
        .when(isSprintPicker, (el) => el.py(6)).when(!isSprintPicker, (el) => el.h(30))
        .when(isHighlighted, (el) => el.bg(t.selected))
        .hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => this.pick(item, cx))
        .child(isSprintPicker
          ? v_flex().flex_1().min_w(0).gap(1)
              .child(div().truncate().font_medium().text_color(isCurrent ? t.accent : t.foreground).child(item.label))
              .child(div().truncate().text_size(11.5).text_color(t.muted).child(item.detail))
          : h_flex().flex_1().min_w(0).gap(10)
              .child(div().w(64).flex_none().truncate().font_medium().text_color(isCurrent ? t.accent : t.foreground).child(item.label))
              .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(item.detail)))
        .when(isCurrent, (el) => el.child(div().flex_none().text_size(11.5).text_color(t.accent).child("Current")));
    };

    const listBody = () => {
      if (this.pickerError) return [div().p(8).text_size(12).text_color(t.blocked).child(this.pickerError)];
      const nothingLoaded = isSprintPicker ? this.sprints == null : !cache;
      if (nothingLoaded && this.pickerSyncing) return [div().p(8).text_size(12).text_color(t.muted).child("Loading…")];
      if (items.length === 0) return [div().p(8).text_size(12).text_color(t.muted).child(`Nothing matches "${this.query.trim()}".`)];
      return items.map(itemRow);
    };

    const heading = isSprintPicker ? `${key} sprint for ${tilde(folder ?? "")}` : `Project for ${tilde(folder ?? "")}`;
    return v_flex().id("jira-picker").size_full().bg(t.popover).text_size(13).text_color(t.foreground)
      .on_key_down((e, cx) => {
        const moves = { escape: null, up: -1, down: 1 };
        if (!(e.key in moves)) return;
        cx.stop_propagation();
        if (e.key === "escape") return closeOverlay(overlay);
        this.movePickerHighlight(moves[e.key], cx);
      })
      .child(v_flex().flex_none().gap(4).p(10).pb(8)
        .child(div().text_size(11.5).text_color(t.dim).truncate().child(heading))
        .child(Input.new(this.search).h(34).px(10).rounded(8).border_1().border_color(t.accent).bg(t.background)
          .text_size(12.8).text_color(t.foreground)))
      .child(v_flex().id("jira-picker-list").h(PICKER_LIST_HEIGHT).flex_none().px(6).overflow_y_scrollbar().children(listBody()))
      .child(h_flex().h(34).flex_none().px(12).gap(8).items_center().justify_between().border_t(1).border_color(t.border)
        .child(div().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(status))
        .child(div().id("jira-picker-resync").flex_none().text_size(12).text_color(t.muted).cursor_pointer()
          .hover((s) => s.text_color(t.foreground)).on_click((_e, cx) => this.resyncPicker(cx)).child("Resync")));
  }

  unlinkFolder(folder, cx) {
    const { [folder]: _removed, ...projects } = this.config.projects;
    this.writeConfig({ ...this.config, projects }, cx);
  }

  toggleSection(name, cx) {
    this.openSections[name] = !this.openSections[name];
    try { localStorage.setItem(`${name}Open`, String(this.openSections[name])); } catch {}
    cx.notify();
  }

  async jira(path, params = {}) {
    const { site, email } = this.config;
    const args = Object.entries(params).map(([name, value]) => `${name}=${value}`);
    const result = await exec(JIRA_GET, [site, email, path, ...args]).catch((e) => ({ code: 1, stdout: "", stderr: String(e) }));
    if (result.code === 3 && result.stderr.includes("NO_TOKEN")) {
      throw { title: "No API token found", detail: "Paste a Jira API token in settings, or put one in ~/.atlassian-token." };
    }
    let body = null;
    try { body = JSON.parse(result.stdout); } catch {}
    if (result.code !== 0 || !body) {
      const jiraMessage = body?.errorMessages?.join(" ") || Object.values(body?.errors ?? {}).join(" ");
      throw { title: "Jira didn't answer", detail: (jiraMessage || result.stderr || result.stdout).trim() || `curl exit ${result.code}` };
    }
    return body;
  }

  refresh(cx, link, { duringRender = false } = {}) {
    if (this.syncing || !this.isConfigured || !link) return;
    const { key, sprintId } = link;
    const projectChanged = linkId(link) !== this.loadedLink;
    this.target = link;
    this.loadedLink = linkId(link);
    this.syncing = true;
    if (projectChanged) { this.issues = []; this.sprint = null; this.error = null; this.unassigned = []; this.team = []; this.fetched = false; }
    if (!duringRender) cx.notify();
    cx.spawn(async (cx) => {
      try {
        this.fieldIds ??= fieldIdsFrom(await this.jira("/rest/api/3/field"));
        const { sprint, points } = this.fieldIds;
        const issueFields = ["summary", "status", "issuetype", "priority", "assignee", sprint, ...points].filter(Boolean).join(",");
        const withoutSprint = sprintId === NO_SPRINT;
        const [found, unassigned, team, pinnedSprint] = await Promise.all([
          this.jira("/rest/api/3/search/jql", {
            jql: `project = "${key}" AND ${sprintClause(sprintId)} AND assignee = currentUser() ORDER BY status, rank`,
            fields: issueFields,
            maxResults: 100,
          }),
          this.jira("/rest/api/3/search/jql", {
            jql: unassignedJql(link),
            fields: issueFields,
            maxResults: 100,
          }),
          this.jira("/rest/api/3/search/jql", {
            jql: teamJql(link),
            fields: issueFields,
            maxResults: 100,
          }),
          sprintId && !withoutSprint ? this.jira(`/rest/agile/1.0/sprint/${sprintId}`) : null,
        ]);
        const toCard = (issue) => ({
          key: issue.key,
          summary: issue.fields.summary,
          status: issue.fields.status.name,
          statusId: issue.fields.status.id,
          category: issue.fields.status.statusCategory?.key,
          points: points.map((id) => issue.fields[id]).find((value) => typeof value === "number") ?? null,
          assignee: issue.fields.assignee?.displayName ?? null,
          avatarUrl: issue.fields.assignee?.avatarUrls?.["48x48"] ?? null,
          typeName: issue.fields.issuetype?.name ?? null,
          typeIconUrl: issue.fields.issuetype?.iconUrl ?? null,
          priorityName: issue.fields.priority?.name ?? null,
          priorityIconUrl: issue.fields.priority?.iconUrl ?? null,
        });
        this.issues = found.issues.map(toCard);
        this.unassigned = unassigned.issues.map(toCard);
        this.team = team.issues.map(toCard);
        this.fetched = true;
        this.sprint = withoutSprint ? null : pinnedSprint ?? [...found.issues, ...unassigned.issues, ...team.issues]
          .flatMap((issue) => issue.fields[sprint] ?? [])
          .find((candidate) => candidate.state === "active") ?? null;
        if (withoutSprint && !(key in this.projectBoardIds)) {
          const boards = await this.jira("/rest/agile/1.0/board", { projectKeyOrId: key, type: "scrum", maxResults: 1 });
          this.projectBoardIds[key] = boards.values[0]?.id ?? null;
        }
        const boardId = withoutSprint ? this.projectBoardIds[key] : this.sprint?.boardId ?? this.sprint?.originBoardId;
        if (boardId && !this.boards[boardId]) {
          this.boards[boardId] = boardColumnsFrom(await this.jira(`/rest/agile/1.0/board/${boardId}/configuration`));
        }
        this.board = boardId ? this.boards[boardId] : null;
        this.error = null;
        cx.notify();
        await Promise.all([
          this.cacheIcons([...this.issues, ...this.unassigned, ...this.team]),
          ...this.issues.filter(inCodeReview).map(async (card) => {
            const reviewed = await this.jira(`/rest/api/3/issue/${card.key}`, { fields: "description,comment" });
            card.reviewLinks = reviewLinksFrom(reviewed.fields);
          }),
        ]);
      } catch (failure) {
        this.error = failure?.title ? failure : { title: "Couldn't read the sprint", detail: String(failure) };
      }
      const now = new Date();
      this.syncedAt = `${pad(now.getHours())}:${pad(now.getMinutes())}`;
      this.syncing = false;
      cx.notify();
    });
  }

  async cacheIcons(cards) {
    const urls = new Set(cards.flatMap((card) => [card.typeIconUrl, card.priorityIconUrl, card.avatarUrl]));
    const missing = [...urls].filter((url) => url && !(url in this.iconPaths));
    const { site, email } = this.config;
    await Promise.all(missing.map(async (url) => {
      const result = await exec(JIRA_ICON, [site, email, url]).catch(() => ({ code: 1, stdout: "" }));
      this.iconPaths[url] = result.code === 0 ? result.stdout.trim() : null;
    }));
  }

  open(path) {
    exec("open", [`${this.config.site}${path}`]);
  }

  render(cx) {
    if (props()?.button) return this.toggleButton();
    if (props()?.picker) return this.renderPicker();
    const t = theme();
    const { cwd, spaceFolder } = focusedFolders();
    const link = linkFor(cwd, this.config?.projects) ?? linkFor(spaceFolder, this.config?.projects);
    const key = link?.key ?? null;
    const withoutSprint = link?.sprintId === NO_SPRINT;
    if (!this.editing && link && linkId(link) !== this.loadedLink) this.refresh(cx, link, { duringRender: true });

    const note = (title, detail) => v_flex().gap(4).px(16).pt(20)
      .child(div().font_semibold().child(title))
      .when(Boolean(detail), (el) => el.child(div().text_size(12).line_height(1.45).text_color(t.muted).child(detail)));

    const field = (id, state) => div().id(id).h(34).px(10).flex().flex_none().items_center().rounded(8).bg(t.background).border_1()
      .border_color(t.border).cursor_text().on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .child(Input.new(state).h_full().text_size(12.5).text_color(t.foreground));

    const label = (text) => div().pt(12).pb(4).text_size(12).text_color(t.muted).child(text);

    const button = (id, text, onClick, solid) => div().id(id).h(28).px(12).flex().flex_none().items_center().rounded(6)
      .text_size(12).font_medium().cursor_pointer()
      .bg(solid ? t.solid : t.hover).text_color(solid ? t.solid_foreground : t.foreground)
      .hover((s) => s.opacity(0.88)).on_click(onClick).child(text);

    const textLink = (id, text, onClick) => div().id(id).text_size(12).text_color(t.muted).cursor_pointer()
      .hover((s) => s.text_color(t.foreground)).on_click(onClick).child(text);

    const iconButton = (id, tooltip, onClick, child) => div().id(id).w(26).h(26).flex().flex_none().items_center().justify_center().rounded(6)
      .text_color(t.muted).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
      .tooltip(tooltip).on_click(onClick).child(child);

    const settings = () => {
      const links = Object.entries(this.config?.projects ?? {});
      return [v_flex().px(16).pt(8)
        .child(label("Jira site"))
        .child(field("jira-site", this.siteInput))
        .child(label("Email"))
        .child(field("jira-email", this.emailInput))
        .child(label("API token, stored in Keychain"))
        .child(field("jira-token", this.tokenInput))
        .when(Boolean(this.settingsError), (el) => el.child(div().pt(8).text_size(12).text_color(t.blocked).child(this.settingsError)))
        .child(h_flex().pt(14).gap(8)
          .child(button("jira-save", "Save", (_e, cx) => this.saveSettings(cx), true))
          .when(this.isConfigured, (el) => el.child(button("jira-cancel", "Cancel", (_e, cx) => { this.editing = false; this.settingsError = null; cx.notify(); }))))
        .child(div().pt(8).text_size(11.5).text_color(t.dim).child("Create a token at id.atlassian.com, under Security, API tokens."))
        .child(div().pt(24).pb(6).text_size(12.5).font_semibold().child("Linked folders"))
        .when(links.length === 0, (el) => el.child(div().text_size(12).text_color(t.muted).child("None yet. Close settings in a space and type its project key.")))
        .children(links.map(([folder, entry]) =>
          h_flex().id(`link-${folder}`).h(28).gap(10).items_center()
            .child(div().w(48).flex_none().text_size(12).font_medium().child(typeof entry === "string" ? entry : entry.key))
            .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.muted).child(tilde(folder)))
            .child(div().id(`unlink-${folder}`).px(6).flex_none().rounded(4).text_color(t.muted).cursor_pointer()
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .tooltip("Unlink folder").on_click((_e, cx) => this.unlinkFolder(folder, cx)).child("×"))))];
    };

    const sprintTrack = () => {
      const days = sprintDays(this.sprint);
      if (days.length === 0) return null;
      const tickColor = { past: t.muted, today: t.accent, future: t.dim + "aa" };
      return v_flex().gap(6)
        .child(h_flex().h(16).gap(3).children(days.map((day, i) => {
          const weekBoundary = i > 0 && day.isWeekend !== days[i - 1].isWeekend;
          const tick = div().id(`day-${i}`).flex_1().h_full().rounded(2).flex().items_center().justify_center()
            .text_size(9.5).font_medium().child(day.letter)
            .when(weekBoundary, (el) => el.ml(5));
          return day.isWeekend
            ? tick.border_1().border_color(tickColor[day.when]).text_color(tickColor[day.when])
            : tick.bg(tickColor[day.when]).text_color(t.background);
        })))
        .child(h_flex().justify_between().text_size(11).text_color(t.muted)
          .child(div().child(shortDate(new Date(this.sprint.startDate))))
          .child(div().child(shortDate(new Date(this.sprint.endDate)))));
    };

    const pointsSummary = () => {
      const pointed = this.issues.filter((issue) => issue.points != null);
      if (pointed.length === 0) return null;
      const total = pointed.reduce((sum, issue) => sum + issue.points, 0);
      const done = pointed.filter((issue) => issue.category === "done").reduce((sum, issue) => sum + issue.points, 0);
      const progress = done === 0 ? "none done yet" : done === total ? "all done" : `${done} done`;
      return div().text_size(12).text_color(t.muted).child(`${plural(total, "point")} on you, ${progress}`);
    };

    const workBar = () => {
      const sprintIssues = [...this.issues, ...this.unassigned, ...this.team];
      if (sprintIssues.length === 0) return null;
      const counts = Object.fromEntries(LEGEND_ORDER.map((phase) => [phase, 0]));
      for (const issue of sprintIssues) counts[phaseOf(issue, this.board)] += 1;
      const present = LEGEND_ORDER.filter((phase) => counts[phase] > 0);
      return v_flex().gap(8)
        .child(h_flex().h(8).gap(2).children(present.map((phase) =>
          div().id(`work-${phase}`).h_full().rounded(2).bg(t[PHASES[phase].tone])
            .w(`${(counts[phase] / sprintIssues.length) * 100}%`))))
        .child(h_flex().flex_wrap().gap_x(14).gap_y(4).text_size(11.5)
          .children(LEGEND_ORDER.map((phase) => h_flex().id(`legend-${phase}`).gap(5).items_center()
            .child(div().w(8).h(8).flex_none().rounded(2).bg(t[PHASES[phase].tone]))
            .child(div().text_color(t.muted).child(PHASES[phase].label))
            .child(div().text_color(counts[phase] ? t.foreground : t.dim).font_medium().child(String(counts[phase]))))));
    };

    const sprintHeader = () => {
      if (!this.sprint && !withoutSprint) return null;
      const headline = withoutSprint ? `${plural(this.issues.length, "open ticket")} on you` : timeLeft(this.sprint);
      return v_flex().flex_none().bg(t.background).gap(12).px(16).pt(14).pb(16).border_b(1).border_color(t.border)
        .child(div().text_size(22).font_semibold().line_height(1.1).text_color(t.foreground).child(headline))
        .children([sprintTrack(), workBar(), pointsSummary()].filter(Boolean));
    };

    const icon = (url, size, round) => {
      const path = url ? this.iconPaths[url] : null;
      return path
        ? image(path).size(size).flex_none().when(Boolean(round), (el) => el.rounded(size / 2))
        : div().size(size).flex_none().rounded(round ? size / 2 : 3).bg(t.hover);
    };

    const reviewColor = t.blocked ?? t.ansi1;
    const issueCard = (issue) => {
      const isDone = issue.category === "done";
      const awaitingMyReview = this.issues.includes(issue) && inCodeReview(issue);
      const phaseColor = awaitingMyReview ? reviewColor : t[PHASES[phaseOf(issue, this.board)].tone] ?? t.muted;
      return v_flex().id(`issue-${issue.key}`).mx(12).mb(8).px(12).pt(10).pb(10).gap(7).rounded(10)
        .bg(t.background).border_1().border_color(awaitingMyReview ? reviewColor + "99" : t.border).cursor_pointer()
        .when(isDone, (el) => el.opacity(0.6))
        .hover((s) => s.border_color(phaseColor))
        .on_click(() => this.open(`/browse/${issue.key}`))
        .child(h_flex().gap(7).items_center().text_size(12)
          .child(div().flex_none().tooltip(issue.typeName ?? "Issue").child(icon(issue.typeIconUrl, 16)))
          .child(div().flex_1().min_w(0).truncate().font_medium().text_color(t.muted).child(issue.key))
          .when(Boolean(issue.priorityIconUrl), (el) => el.child(div().flex_none()
            .tooltip(`Priority ${issue.priorityName}`).child(icon(issue.priorityIconUrl, 14))))
          .when(issue.points != null, (el) => el.child(div().flex_none().min_w(20).h(18).px(6).flex().items_center().justify_center()
            .rounded(9).bg(t.hover).text_size(11.5).font_medium().text_color(t.foreground)
            .tooltip(plural(issue.points, "story point")).child(`${issue.points} pt`))))
        .child(div().text_size(14).font_medium().line_height(1.4).text_color(t.foreground)
          .when(isDone, (el) => el.line_through()).child(issue.summary))
        .child(h_flex().flex_wrap().gap(6)
          .child(h_flex().min_w(0).h(20).px(8).gap(6).items_center().rounded(10).bg(phaseColor + "22")
            .child(awaitingMyReview
              ? svg("mods/jira/review.svg").size(13).flex_none().text_color(phaseColor)
              : div().size(6).flex_none().rounded(3).bg(phaseColor))
            .child(div().min_w(0).truncate().text_size(11.5).font_medium().text_color(phaseColor).child(issue.status))))
        .when(awaitingMyReview && issue.reviewLinks?.length > 0, (el) => el.child(v_flex().mt(3).gap(5)
          .children(issue.reviewLinks.map((link) => h_flex()
            .id(`mr-${issue.key}-${link.label}`).h(32).px(10).gap(9).items_center().rounded(7)
            .bg(reviewColor + "1a").border_1().border_color(reviewColor + "40").cursor_pointer()
            .hover((s) => s.bg(reviewColor + "33").border_color(reviewColor))
            .tooltip(`Open ${link.url}`)
            .on_click((_e, cx) => {
              cx.stop_propagation();
              exec("open", [link.url]);
            })
            .child(svg("mods/jira/merge-request.svg").size(15).flex_none().text_color(reviewColor))
            .child(div().flex_1().min_w(0).truncate().text_size(12.5).font_medium().text_color(t.foreground).child(link.repo))
            .child(div().flex_none().text_size(12.5).font_semibold().text_color(reviewColor).child(link.ref))))));
    };

    const reviewSection = { label: "Waiting on your review", color: reviewColor, issues: this.issues.filter(inCodeReview) };
    const sections = [reviewSection, ...SECTION_ORDER
      .map((phase) => ({
        label: PHASES[phase].label,
        color: t[PHASES[phase].tone],
        issues: this.issues.filter((issue) => !inCodeReview(issue) && phaseOf(issue, this.board) === phase),
      }))]
      .filter((section) => section.issues.length > 0);

    const body = () => {
      if (this.configError) return [note("Can't read config", this.configError)];
      if (this.editing) return settings();
      if (!key) {
        const folder = spaceFolder || cwd;
        return [v_flex().px(16).pt(20).gap(4)
          .child(div().font_semibold().child("Link this space to a Jira project"))
          .child(div().pb(10).text_size(12).text_color(t.muted).child(folder ? tilde(folder) : "This space has no folder to link."))
          .when(Boolean(folder), (el) => el.child(h_flex().child(button("jira-choose-project", "Choose project", () => this.openPicker("project", { folder }), true))))];
      }
      if (this.error) return [note(this.error.title, this.error.detail)];
      if (this.syncing && !this.fetched) return [note(withoutSprint ? "Loading tickets…" : "Loading sprint…")];
      const collapsible = (name, label, issues, jql, renderOpen) => {
        if (issues.length === 0) return [];
        const isOpen = this.openSections[name];
        return [
          h_flex().px(16).pt(20).pb(8).items_center().justify_between().text_size(12)
            .child(h_flex().id(`jira-${name}-toggle`).gap(6).items_baseline().cursor_pointer()
              .text_color(t.muted).hover((s) => s.text_color(t.foreground))
              .on_click((_e, cx) => this.toggleSection(name, cx))
              .child(div().w(10).child(isOpen ? "▾" : "▸"))
              .child(div().font_medium().child(label))
              .child(div().text_color(t.dim).child(String(issues.length))))
            .when(isOpen, (el) => el.child(textLink(`jira-${name}-open`, "Open in Jira",
              () => this.open(`/issues/?jql=${encodeURIComponent(jql)}`)))),
          ...(isOpen ? renderOpen(issues) : []),
        ];
      };
      const byPerson = (issues) => {
        const people = [...new Set(issues.map((issue) => issue.assignee))].sort((a, b) => a.localeCompare(b));
        return people.flatMap((person) => {
          const theirs = issues.filter((issue) => issue.assignee === person);
          return [
            h_flex().id(`person-${person}`).px(16).pt(10).pb(8).gap(8).items_center().text_size(12)
              .child(icon(theirs[0].avatarUrl, 22, true))
              .child(div().font_medium().text_color(t.foreground).child(person))
              .child(div().text_color(t.dim).child(String(theirs.length))),
            ...theirs.map(issueCard),
          ];
        });
      };
      const unassignedSection = collapsible("unassigned", "Unassigned", this.unassigned, unassignedJql(link), (issues) => issues.map(issueCard));
      const customer = this.config?.customer;
      const isWithCustomer = (issue) => Boolean(customer) && issue.assignee === customer;
      const withCustomer = this.team.filter(isWithCustomer);
      const customerSection = withCustomer.length === 0 ? [] : [
        h_flex().px(16).pt(20).pb(8).gap(6).items_baseline().text_size(12)
          .child(div().font_medium().text_color(t.ansi6).child("With the customer"))
          .child(div().text_color(t.dim).child(String(withCustomer.length))),
        ...withCustomer.map(issueCard),
      ];
      const teamSection = collapsible("team", "Team", this.team.filter((issue) => !isWithCustomer(issue)), teamJql(link), byPerson);
      const myIssues = this.issues.length === 0
        ? [note("Nothing assigned to you", withoutSprint
            ? `${key} has no open tickets assigned to you.`
            : `${sprintName ?? `${key}'s active sprint`} has no issues assigned to you.`)]
        : sections.flatMap((section) => [
            h_flex().px(16).pt(16).pb(8).gap(6).items_baseline().text_size(12)
              .child(div().font_medium().text_color(section.color).child(section.label))
              .child(div().text_color(t.dim).child(String(section.issues.length))),
            ...section.issues.map(issueCard),
          ]);
      return [...myIssues, ...customerSection, ...unassignedSection, ...teamSection];
    };

    const sprintName = this.sprint?.name?.replace(new RegExp(`^\\[${key}\\]\\s*`), "");
    const title = this.editing ? "Jira settings" : withoutSprint ? "No sprint" : sprintName ?? (key ? "Active sprint" : "Jira");
    const boardId = withoutSprint ? this.projectBoardIds[key] : this.sprint?.boardId ?? this.sprint?.originBoardId;
    const pinnedSprint = Boolean(link?.sprintId) && !withoutSprint;
    const showFooter = !this.editing && Boolean(key) && (this.syncedAt != null || boardId);
    const sprintTooltip = withoutSprint
      ? "Your open tickets, click to pick a sprint"
      : pinnedSprint ? "Pinned sprint, click to change" : "Following the active sprint, click to pin one";
    return v_flex().size_full().bg(t.chrome).text_size(13).text_color(t.foreground)
      .child(h_flex().h(44).flex_none().bg(t.background).pl(16).pr(10).gap(4).items_center()
        .when(this.editing || (!this.sprint && !withoutSprint), (el) => el.border_b(1).border_color(t.border))
        .when(!this.editing && Boolean(link), (el) => el.child(h_flex().id("jira-project").h(24).px(8).mr(6).gap(5).flex_none()
          .items_center().rounded(6).border_1().border_color(t.border).cursor_pointer()
          .hover((s) => s.bg(t.hover).border_color(t.muted))
          .tooltip("Switch project for this folder")
          .on_click(() => this.openPicker("project", link))
          .child(div().text_size(12).font_medium().child(key))
          .child(div().text_size(10).text_color(t.muted).child("▾"))))
        .child(this.editing || !link
          ? div().flex_1().min_w(0).truncate().font_semibold().child(title)
          : h_flex().flex_1().min_w(0).child(h_flex().id("jira-sprint").min_w(0).h(26).px(6).ml(-6).gap(5).items_center().rounded(6)
              .cursor_pointer().hover((s) => s.bg(t.hover))
              .tooltip(sprintTooltip)
              .on_click(() => this.openPicker("sprint", link))
              .child(div().min_w(0).truncate().font_semibold().child(title))
              .when(pinnedSprint, (el) => el.child(div().flex_none().text_size(11).text_color(t.accent).child("Pinned")))
              .child(div().flex_none().text_size(10).text_color(t.muted).child("▾"))))
        .when(!this.editing && Boolean(key), (el) => el.child(iconButton("jira-refresh", "Refresh sprint (⌘⇧J)", (_e, cx) => this.refresh(cx, link),
          svg("mods/jira/refresh.svg").size(14).flex_none().text_color(this.syncing ? t.foreground : t.muted)
            .when(Boolean(this.syncing), (el) => el.spin(900)))))
        .child(iconButton("jira-settings", this.editing ? "Close settings" : "Settings",
          (_e, cx) => { if (this.isConfigured) { this.editing = !this.editing; cx.notify(); } },
          div().text_size(14).text_color(this.editing ? t.foreground : t.muted).child("⚙"))))
      .children([!this.editing && key && !this.error ? sprintHeader() : null].filter(Boolean))
      .child(v_flex().id("jira-body").flex_1().min_h(0).overflow_y_scrollbar().pb(16).children(body()))
      .when(showFooter, (el) => el.child(h_flex().h(36).flex_none().px(16).items_center().justify_between().border_t(1).border_color(t.border)
        .child(boardId
          ? textLink("jira-board", "Open board", () => this.open(`/jira/software/projects/${key}/boards/${boardId}`))
          : div())
        .when(this.syncedAt != null, (el) => el.child(div().text_size(11.5).text_color(t.dim).child(`Synced ${this.syncedAt}`)))));
  }
}
