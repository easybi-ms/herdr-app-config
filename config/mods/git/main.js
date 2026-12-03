import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, Scrollbar } from "gpui-base";
import { spaces, panes, focused, exec, run, theme, settings, layout, props, shared, setShared, readTextFile, home } from "herdr";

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
  return Boolean(panel) && !panel.hidden && find(layout(), "panel-body")?.active === "git";
}

function location() {
  const space = spaces().find((s) => s.active), f = focused();
  const pane = f?.pane ? panes().find((p) => p.pane === f.pane) : null;
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  return { cwd: pane?.cwd || f?.cwd || space?.folder, on, spaceId: space?.id };
}

// Reads must not write under .git: an index refresh or lock would race the agents committing there.
const READ = ["--no-optional-locks", "-c", "core.fsmonitor=false"];
const GITBUTLER_BRANCH = "gitbutler/workspace";
const JIRA_KEY = /[A-Z][A-Z0-9]+-\d+/;
const firstLine = (text) => (text ?? "").split("\n")[0];
const outputOf = (result) => (result.stderr || result.stdout).trim();
const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;

async function quickStatus(cwd, on) {
  const result = await exec("git", [...READ, "status", "--porcelain=v2", "--branch", "--untracked-files=normal"], { cwd, on, timeout: 10000 });
  if (result.code !== 0) return null;
  const status = { branch: null, ahead: 0, behind: 0, hasUpstream: false, changed: 0, conflicts: 0 };
  for (const line of result.stdout.split("\n")) {
    if (line.startsWith("# branch.head ")) status.branch = line.slice(14);
    else if (line.startsWith("# branch.upstream ")) status.hasUpstream = true;
    else if (line.startsWith("# branch.ab ")) {
      const [, ahead, behind] = /\+(\d+) -(\d+)/.exec(line) ?? [];
      status.ahead = Number(ahead) || 0;
      status.behind = Number(behind) || 0;
    } else if (line.startsWith("u ")) { status.conflicts++; status.changed++; }
    else if (/^[12?] /.test(line)) status.changed++;
  }
  status.isGitButler = status.branch === GITBUTLER_BRANCH;
  return status;
}

async function folderStatus(cwd, on) {
  const status = await quickStatus(cwd, on).catch(() => null);
  if (status) return { status, repos: [] };
  const nested = await exec("find", [cwd, "-mindepth", "2", "-maxdepth", "2", "-name", ".git"], { on, timeout: 10000 }).catch(() => null);
  const folders = (nested?.stdout ?? "").split("\n").filter(Boolean).map((gitDir) => gitDir.slice(0, -"/.git".length)).sort();
  const repos = await Promise.all(folders.map(async (folder) => ({
    name: folder.split("/").pop(),
    folder,
    status: await quickStatus(folder, on).catch(() => null),
  })));
  return { status: null, repos: repos.filter((repo) => repo.status) };
}

function combined(statuses) {
  const total = { ahead: 0, behind: 0, changed: 0, conflicts: 0 };
  for (const status of statuses) for (const key in total) total[key] += status[key];
  return total;
}

const branchLabelOf = (status) => status.isGitButler ? "GitButler" : status.branch ?? "detached";

function ciSummary(checks) {
  if (!checks?.length) return null;
  const outcomes = checks.map((c) => c.conclusion || c.state || c.status);
  if (outcomes.some((o) => ["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED"].includes(o))) return "fail";
  if (outcomes.some((o) => ["IN_PROGRESS", "QUEUED", "PENDING", "EXPECTED", "WAITING"].includes(o))) return "pending";
  return "pass";
}

async function pullRequests(root, on) {
  const origin = await exec("git", ["remote", "get-url", "origin"], { cwd: root, on });
  if (origin.code !== 0 || !origin.stdout.includes("github.com")) return null;
  const fields = "number,headRefName,state,isDraft,reviewDecision,statusCheckRollup,url";
  const result = await exec("gh", ["pr", "list", "--state", "all", "--limit", "40", "--json", fields], { cwd: root, on, timeout: 20000 });
  if (result.code !== 0) return null;
  const byBranch = {};
  for (const pr of JSON.parse(result.stdout)) {
    byBranch[pr.headRefName] ??= { ...pr, ci: ciSummary(pr.statusCheckRollup) };
  }
  return byBranch;
}

const PUSH_STATE = {
  completelyUnpushed: "not pushed",
  unpushedCommits: "commits to push",
  unpushedCommitsRequiringForce: "needs force push",
  nothingToPush: "pushed",
  integrated: "merged",
};

export default class Git extends View {
  init(_props, cx) {
    this.repo = null;
    this.overview = [];
    this.prs = null;
    this.picked = null;
    this.refreshStatus(cx);
    if (props()?.button) {
      cx.timer.every(5000, (cx) => this.refreshStatus(cx));
      return;
    }
    cx.spawn(async () => {
      const config = await readTextFile(`${home()}/.config/herdr-app/mods/jira/config.json`).catch(() => null);
      this.jiraSite = config ? JSON.parse(config).site : null;
    });
    this.refresh(cx);
    cx.timer.every(5000, (cx) => { if (panelOpen()) this.refresh(cx); });
    cx.timer.every(30000, (cx) => { if (panelOpen()) this.refreshOverview(cx); });
    cx.timer.every(60000, (cx) => { if (panelOpen()) this.refreshPullRequests(cx); });
    this.refreshOverview(cx);
  }

  target() {
    const here = location();
    const pickedHere = this.picked && this.picked.spaceId === here.spaceId;
    if (!pickedHere) this.picked = null;
    return pickedHere ? { ...here, cwd: this.picked.folder } : here;
  }

  refreshStatus(cx) {
    const { cwd, on } = location();
    if (!cwd || this.statusLoading) return;
    this.statusLoading = true;
    cx.spawn(async (cx) => {
      try { this.folder = await folderStatus(cwd, on); }
      catch { this.folder = null; }
      finally { this.statusLoading = false; cx.notify(); }
    });
  }

  refresh(cx) {
    const { cwd, on } = this.target();
    if (!cwd || this.loading) return;
    this.loading = true;
    cx.spawn(async (cx) => {
      try {
        const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on });
        if (top.code !== 0) { this.repo = null; return; }
        const root = top.stdout.trim();
        const repoChanged = this.repo?.root !== root || this.repo?.on !== on;
        const status = await quickStatus(root, on);
        const repo = { root, on, name: root.split("/").pop(), status };
        if (status?.isGitButler) {
          const workspace = await exec("but", ["status", "--json"], { cwd: root, on, timeout: 20000 });
          if (workspace.code !== 0) throw new Error(outputOf(workspace));
          repo.workspace = JSON.parse(workspace.stdout);
        } else {
          const [log, branches, unpushed] = await Promise.all([
            exec("git", [...READ, "log", "-n", "12", "--format=%h%x09%s%x09%cr"], { cwd: root, on }),
            exec("git", [...READ, "for-each-ref", "--sort=-committerdate", "--count=8", "--format=%(refname:short)%09%(upstream:track)%09%(committerdate:relative)", "refs/heads"], { cwd: root, on }),
            exec("git", [...READ, "rev-list", "--count", "HEAD", "--not", "--remotes"], { cwd: root, on }),
          ]);
          repo.unpushed = unpushed.code === 0 ? Number(unpushed.stdout.trim()) || 0 : status.ahead;
          repo.commits = log.code === 0 ? log.stdout.trim().split("\n").filter(Boolean).map((line) => {
            const [sha, subject, when] = line.split("\t");
            return { sha, subject, when };
          }) : [];
          repo.branches = branches.code === 0 ? branches.stdout.trim().split("\n").filter(Boolean).map((line) => {
            const [name, track, when] = line.split("\t");
            return { name, track: track.replace(/[[\]]/g, ""), when };
          }) : [];
        }
        this.repo = repo;
        this.error = null;
        if (repoChanged) { this.prs = null; this.refreshPullRequests(cx); }
      } catch (e) {
        this.error = String(e);
      } finally {
        this.loading = false;
        cx.notify();
      }
    });
  }

  refreshPullRequests(cx) {
    const repo = this.repo;
    if (!repo) return;
    cx.spawn(async (cx) => {
      const prs = await pullRequests(repo.root, repo.on).catch(() => null);
      if (this.repo?.root === repo.root) { this.prs = prs; cx.notify(); }
    });
  }

  refreshOverview(cx) {
    const allPanes = panes();
    const targets = spaces().map((space) => {
      const shownTab = space.tabs.find((tab) => tab.active) ?? space.tabs[0];
      const tabIds = [shownTab?.id, ...space.tabs.map((tab) => tab.id)];
      const pane = tabIds.map((id) => allPanes.find((p) => p.tab === id && p.cwd)).find(Boolean);
      return { spaceId: space.id, cwd: pane?.cwd || space.folder, on: space.machine };
    }).filter((target) => target.cwd);
    cx.spawn(async (cx) => {
      this.overview = await Promise.all(targets.map(async (target) => ({ ...target, ...(await folderStatus(target.cwd, target.on)) })));
      cx.notify();
    });
  }

  refreshAll(cx) {
    this.refresh(cx);
    this.refreshOverview(cx);
    this.refreshPullRequests(cx);
  }

  pick(folder, cx) {
    this.picked = folder ? { folder, spaceId: location().spaceId } : null;
    this.repo = null;
    this.prs = null;
    this.refresh(cx);
    cx.notify();
  }

  act(label, command, args, cx) {
    const repo = this.repo;
    if (!repo || this.busy) return;
    this.busy = label;
    this.note = null;
    cx.spawn(async (cx) => {
      try {
        const result = await exec(command, args, { cwd: repo.root, on: repo.on, timeout: 120000 });
        this.note = { ok: result.code === 0, text: result.code === 0 ? `${label} finished` : `${label} failed: ${outputOf(result)}` };
      } catch (e) {
        this.note = { ok: false, text: `${label} failed: ${e}` };
      } finally {
        this.busy = null;
        this.refreshAll(cx);
        cx.notify();
      }
    });
    cx.notify();
  }

  inTerminal(argv) {
    if (this.repo) run("terminal.open", { argv, folder: this.repo.root, place: "right" });
  }

  pushBranch(branch, cx) {
    const { status } = this.repo;
    if (status.isGitButler) return this.act("Push", "but", ["push", branch], cx);
    const args = status.hasUpstream ? ["push"] : ["push", "-u", "origin", branch];
    this.act("Push", "git", args, cx);
  }

  draftPullRequest(branch) {
    if (this.repo.status.isGitButler) return this.inTerminal(["but", "pr", "new", "--draft", branch]);
    this.inTerminal(["gh", "pr", "create", "--draft", "--fill", "--head", branch]);
  }

  attentionColor(status, t) {
    if (status.conflicts > 0) return t.ansi1;
    if (status.changed > 0) return t.blocked;
    if (status.ahead > 0) return t.accent;
    return null;
  }

  figures(status, t) {
    const figures = [];
    if (status.conflicts > 0) figures.push(div().text_color(t.ansi1).child(plural(status.conflicts, "conflict")));
    else if (status.changed > 0) figures.push(div().text_color(t.blocked).child(`${status.changed} changed`));
    if (status.ahead > 0) figures.push(div().text_color(t.accent).child(`↑${status.ahead}`));
    if (status.behind > 0) figures.push(div().text_color(t.muted).child(`↓${status.behind}`));
    return figures;
  }

  rail(color, t, height = 18) {
    return div().w(3).h(height).flex_none().rounded(2).bg(color ?? t.border);
  }

  toggleButton() {
    const t = theme();
    const open = panelOpen();
    const folder = this.folder;
    const statuses = folder?.status ? [folder.status] : (folder?.repos ?? []).map((repo) => repo.status);
    const total = statuses.length ? combined(statuses) : null;
    const label = folder?.status ? (folder.status.isGitButler ? "workspace" : folder.status.branch ?? "detached")
      : folder?.repos.length ? plural(folder.repos.length, "repo") : "Git";
    return h_flex().size_full().items_center().justify_center()
      .child(h_flex().id("git-toggle").h(28).max_w_full().px(10).gap(6).items_center().rounded(7).text_size(12.5).cursor_pointer()
        .text_color(open ? t.foreground : t.muted).when(open, (el) => el.bg(t.selected))
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click(() => {
          if (open) return run("layout.hide", { id: "panel" });
          const enabled = shared("workspace.panels") ?? ["files", "changes"];
          if (!enabled.includes("git")) setShared("workspace.panels", [...enabled, "git"]);
          run("layout.select", { stack: "panel-body", child: "git" });
          run("layout.show", { id: "panel" });
        })
        .child(svg("mods/git/git.svg").size(15).flex_none().text_color(total ? this.attentionColor(total, t) ?? t.ansi2 : t.dim))
        .child(div().min_w(0).truncate().child(label))
        .when(total?.ahead > 0, (el) => el.child(div().flex_none().text_color(t.accent).child(`↑${total.ahead}`)))
        .when(total?.changed > 0, (el) => el.child(div().flex_none().text_color(total.conflicts ? t.ansi1 : t.blocked).child(String(total.changed)))));
  }

  chip(text, color) {
    return div().flex_none().px(6).py(1).rounded(4).bg(color + "22").text_size(10.5).text_color(color).child(text);
  }

  button(id, label, onClick, t, primary = false) {
    const disabled = Boolean(this.busy);
    return div().id(id).flex_none().h(24).px(9).flex().items_center().rounded(6).text_size(11.5)
      .when(primary, (el) => el.bg(t.solid).text_color(t.solid_foreground))
      .when(!primary, (el) => el.text_color(t.muted))
      .when(!disabled, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click((_e, cx) => onClick(cx)))
      .when(disabled && this.busy !== label, (el) => el.text_color(t.dim))
      .child(this.busy === label ? `${label}…` : label);
  }

  branchBadges(name, t) {
    const badges = [];
    const jiraKey = JIRA_KEY.exec(name)?.[0];
    if (jiraKey && this.jiraSite) {
      badges.push(div().id(`jira-${name}`).flex_none().cursor_pointer().rounded(4).hover((s) => s.bg(t.hover))
        .on_click(() => exec("open", [`${this.jiraSite}/browse/${jiraKey}`]))
        .child(this.chip(jiraKey, t.ansi4)));
    }
    const pr = this.prs?.[name];
    if (pr) {
      const [label, color] = pr.state === "MERGED" ? ["merged", t.ansi5]
        : pr.state === "CLOSED" ? ["closed", t.dim]
        : pr.isDraft ? ["draft", t.muted]
        : pr.reviewDecision === "APPROVED" ? ["approved", t.ansi2]
        : pr.reviewDecision === "CHANGES_REQUESTED" ? ["changes requested", t.ansi1]
        : ["in review", t.accent];
      badges.push(div().id(`pr-${name}`).flex_none().cursor_pointer().rounded(4).hover((s) => s.bg(t.hover))
        .on_click(() => exec("open", [pr.url]))
        .child(this.chip(`#${pr.number} ${label}`, color)));
      const ciStates = { pass: ["checks pass", t.ansi2], fail: ["checks fail", t.ansi1], pending: ["checks running", t.blocked] };
      if (pr.ci && pr.state === "OPEN") badges.push(this.chip(...ciStates[pr.ci]));
    }
    return badges;
  }

  branchActions(name, canPush, t) {
    const actions = [];
    if (canPush) actions.push(this.button(`push-${name}`, "Push", (cx) => this.pushBranch(name, cx), t, true));
    if (this.prs && !this.prs[name]) actions.push(this.button(`pr-new-${name}`, "Draft PR", () => this.draftPullRequest(name), t));
    return actions;
  }

  subheading(text, t) {
    return div().flex_none().pt(14).pb(4).text_size(11.5).font_semibold().text_color(t.muted).child(text);
  }

  commitRow(key, sha, subject, detail, t, unpushed) {
    return h_flex().id(`commit-${key}`).h(22).flex_none().gap(8).items_center().text_size(12)
      .child(this.rail(unpushed ? t.accent : t.background, t, 14))
      .child(div().w(54).flex_none().font_family(settings().font_family ?? "JetBrains Mono").text_size(10.5).text_color(t.dim).child(sha))
      .child(div().flex_1().min_w(0).truncate().text_color(unpushed ? t.foreground : t.muted).child(subject))
      .when(Boolean(detail), (el) => el.child(div().flex_none().text_size(10.5).text_color(t.dim).child(detail)));
  }

  branchHeading(name, color, meta, actions, t) {
    return v_flex().flex_none().gap(6)
      .child(h_flex().gap(8).items_center().flex_wrap()
        .child(this.rail(color, t))
        .child(div().text_size(14).font_semibold().min_w(0).truncate().child(name))
        .children(this.branchBadges(name, t)))
      .child(h_flex().pl(11).gap(10).items_center().text_size(11.5).text_color(t.muted)
        .children(meta)
        .child(div().flex_1())
        .children(actions));
  }

  gitButlerView(t) {
    const { workspace } = this.repo;
    const sections = [];
    const unassigned = workspace.uncommittedChanges ?? [];
    if (unassigned.length) {
      sections.push(v_flex().flex_none().gap(2)
        .child(h_flex().gap(8).items_center().pb(4)
          .child(this.rail(t.blocked, t))
          .child(div().font_semibold().child(`${plural(unassigned.length, "unassigned change")}`)))
        .children(unassigned.slice(0, 8).map((change) => div().pl(11).text_size(11.5).text_color(t.muted).truncate().child(change.filePath)))
        .when(unassigned.length > 8, (el) => el.child(div().pl(11).text_size(11).text_color(t.dim).child(`and ${unassigned.length - 8} more`))));
    }
    for (const stack of workspace.stacks ?? []) {
      for (const branch of stack.branches) {
        const needsPush = ["completelyUnpushed", "unpushedCommits", "unpushedCommitsRequiringForce"].includes(branch.branchStatus) && branch.commits.length > 0;
        const color = branch.branchStatus === "unpushedCommitsRequiringForce" ? t.ansi1 : needsPush ? t.accent : branch.branchStatus === "integrated" ? t.ansi5 : null;
        const assigned = stack.assignedChanges?.length ?? 0;
        const meta = [div().child(`${plural(branch.commits.length, "commit")}, ${PUSH_STATE[branch.branchStatus] ?? branch.branchStatus}`)];
        if (assigned > 0) meta.push(div().text_color(t.blocked).child(`${assigned} assigned`));
        if (branch.upstreamCommits.length > 0) meta.push(div().text_color(t.blocked).child(`↓${branch.upstreamCommits.length} on remote`));
        sections.push(v_flex().flex_none().gap(4).when(sections.length > 0, (el) => el.pt(12).border_t(1).border_color(t.border))
          .child(this.branchHeading(branch.name, color, meta, this.branchActions(branch.name, needsPush, t), t))
          .child(v_flex().pt(4).children(branch.commits.slice(0, 6).map((commit) =>
            this.commitRow(commit.commitId, commit.commitId.slice(0, 7), firstLine(commit.message), commit.conflicted ? "conflicted" : null, t, needsPush))))
          .when(branch.commits.length > 6, (el) => el.child(div().pl(11).text_size(11).text_color(t.dim).child(`and ${branch.commits.length - 6} older`))));
      }
    }
    if (!sections.length) sections.push(div().text_color(t.muted).child("Workspace is clean. No branches applied."));
    return sections;
  }

  plainGitView(t) {
    const { status, commits, branches } = this.repo;
    const branch = status.branch;
    const canPush = this.repo.unpushed > 0;
    const meta = [div().child(!status.hasUpstream ? "not on remote yet" : status.ahead || status.behind ? `↑${status.ahead} ↓${status.behind}` : "up to date")];
    if (status.changed > 0) meta.push(div().text_color(t.blocked).child(`${status.changed} uncommitted`));
    const sections = [
      this.branchHeading(branch ?? "detached HEAD", this.attentionColor(status, t), meta, branch ? this.branchActions(branch, canPush, t) : [], t),
      this.subheading(this.repo.unpushed > 0 ? `Recent commits, ${this.repo.unpushed} not pushed` : "Recent commits", t),
      ...commits.map((commit, i) => this.commitRow(commit.sha, commit.sha, commit.subject, commit.when, t, i < this.repo.unpushed)),
    ];
    const others = branches.filter((b) => b.name !== branch);
    if (others.length) {
      sections.push(this.subheading("Other branches", t));
      sections.push(...others.map((b) => h_flex().id(`branch-${b.name}`).h(26).flex_none().gap(6).items_center().text_size(12)
        .child(div().min_w(0).truncate().child(b.name))
        .children(this.branchBadges(b.name, t))
        .child(div().flex_1())
        .when(Boolean(b.track), (el) => el.child(div().flex_none().text_size(10.5).text_color(t.muted).child(b.track)))
        .child(div().flex_none().text_size(10.5).text_color(t.dim).child(b.when))));
    }
    return sections;
  }

  listRow(id, name, detail, status, onClick, t) {
    return h_flex().id(id).h(30).flex_none().px(6).gap(10).items_center().rounded(6).text_size(12.5).cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); onClick(cx); })
      .child(this.rail(this.attentionColor(status, t), t))
      .child(div().w(150).flex_none().truncate().child(name))
      .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(detail))
      .child(h_flex().flex_none().gap(8).text_size(11.5).children(this.figures(status, t)));
  }

  currentSpaceRow() {
    const spaceId = location().spaceId;
    return this.overview.find((row) => row.spaceId === spaceId);
  }

  spaceRepoList(t) {
    const row = this.currentSpaceRow();
    if (!row?.repos.length) {
      const message = this.loading || !row ? "Looking for repositories…" : "No git repositories here. Open a terminal inside a repo to see its branches.";
      return [div().pt(4).text_color(t.muted).child(message)];
    }
    return row.repos.map((repo) => this.listRow(`repo-${repo.folder}`, repo.name, branchLabelOf(repo.status), repo.status, (cx) => this.pick(repo.folder, cx), t));
  }

  otherSpaces(t) {
    const liveSpaces = spaces();
    const rows = this.overview
      .map((row) => ({ ...row, space: liveSpaces.find((space) => space.id === row.spaceId) }))
      .filter((row) => row.space && !row.space.active && (row.status || row.repos.length));
    if (!rows.length) return [];
    return [
      div().flex_none().mt(18).pt(12).pb(4).border_t(1).border_color(t.border).text_size(11.5).font_semibold().text_color(t.muted).child("Other spaces"),
      ...rows.map(({ space, status, repos }) => {
        const detail = status ? branchLabelOf(status) : plural(repos.length, "repo");
        const summary = status ?? combined(repos.map((repo) => repo.status));
        return this.listRow(`space-${space.id}`, space.name, detail, summary, () => run("space.select", { id: space.id }), t);
      }),
    ];
  }

  header(t) {
    const repo = this.repo;
    const space = spaces().find((s) => s.active);
    const row = this.currentSpaceRow();
    const title = repo ? repo.name : space?.name ?? "Git";
    const subtitle = repo?.status?.isGitButler ? "GitButler workspace" : !repo && row?.repos.length ? (row.repos.length === 1 ? "1 repository" : `${row.repos.length} repositories`) : null;
    const behindTarget = repo?.workspace?.upstreamState?.behind;
    return h_flex().h(46).flex_none().px(12).gap(8).items_center().border_b(1).border_color(t.border)
      .when(Boolean(this.picked), (el) => el
        .child(div().id("git-back").flex_none().h(24).px(6).flex().items_center().rounded(6).text_color(t.muted).cursor_pointer()
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => this.pick(null, cx))
          .child(`‹ ${space?.name ?? "Back"}`))
        .child(div().text_color(t.dim).child("/")))
      .child(div().min_w(0).truncate().text_size(14).font_semibold().child(title))
      .when(Boolean(subtitle), (el) => el.child(div().flex_none().text_size(11.5).text_color(t.muted).child(subtitle)))
      .when(behindTarget > 0, (el) => el.child(this.chip(`target ↓${behindTarget}`, t.blocked)))
      .child(div().flex_1())
      .when(Boolean(repo), (el) => el
        .child(this.button("git-fetch", "Fetch", (cx) => this.act("Fetch", "git", ["fetch", "--all", "--prune"], cx), t))
        .child(this.button("git-tool", repo.status?.isGitButler ? "but tui" : "lazygit",
          () => this.inTerminal(repo.status?.isGitButler ? ["but", "tui"] : ["lazygit"]), t)))
      .child(div().id("git-refresh").flex_none().size(24).flex().items_center().justify_center().rounded(6).text_color(t.muted).cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click((_e, cx) => this.refreshAll(cx))
        .child(svg("mods/git/refresh.svg").size(13)));
  }

  render(cx) {
    if (props()?.button) return this.toggleButton();
    const t = theme();
    const repo = this.repo;
    const current = repo?.workspace ? this.gitButlerView(t) : repo?.commits ? this.plainGitView(t) : this.spaceRepoList(t);
    return v_flex().id("git").size_full().min_h(0).rounded(10).overflow_hidden().bg(t.background).border_1().border_color(t.border).text_color(t.foreground).text_size(13)
      .child(this.header(t))
      .when(Boolean(this.note), (el) => el.child(div().px(14).py(6).text_size(11.5).border_b(1).border_color(t.border)
        .text_color(this.note.ok ? t.ansi2 : t.ansi1).child(this.note.text)))
      .when(Boolean(this.error), (el) => el.child(div().px(14).py(6).text_size(11.5).text_color(t.ansi1).child(this.error)))
      .child(div().flex_1().min_h(0).relative()
        .child(v_flex().id("git-body").absolute().inset_0().overflow_y_scroll().px(12).py(12)
          .children(current)
          .children(this.otherSpaces(t)))
        .child(Scrollbar.vertical("git-body").absolute().inset_0()));
  }
}
