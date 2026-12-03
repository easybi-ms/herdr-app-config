# herdr-app-config

![herdr-app-config: 33 mods, 5 layouts, one install script](art/banner.svg)

[![License: Apache 2.0](https://img.shields.io/badge/license-Apache%202.0-7E9CD8)](LICENSE)
[![Herdr app 0.1.18](https://img.shields.io/badge/Herdr%20app-0.1.18-98BB6C)](https://herdr.dev)
[![Platform: macOS](https://img.shields.io/badge/platform-macOS-957FB8)](#compatibility)
[![Latest release](https://img.shields.io/github/v/release/easybi-ms/herdr-app-config?color=D27E99)](https://github.com/easybi-ms/herdr-app-config/releases)
[![Last commit](https://img.shields.io/github/last-commit/easybi-ms/herdr-app-config?color=E6C384)](https://github.com/easybi-ms/herdr-app-config/commits/main)

A ready-made Herdr app setup: 33 mods, five layouts, themes, key bindings and settings. Run one script and Herdr looks and works like this.

## Compatibility

Tested with Herdr app 0.1.18 and the `herdr` CLI 0.9.5 on macOS 26.7. Mods use the app's mod API, so other app versions are untested and may fail to load some of them.

Some mods call macOS tools (`security`, `open`). On Linux expect the Jira token storage and a few buttons to fail.

## Install with Claude Code

Paste this into Claude Code:

```
Clone https://github.com/easybi-ms/herdr-app-config and run its install.sh, then walk me through the "Mods that need setup" section of its README.
```

## Install by hand

```sh
git clone https://github.com/easybi-ms/herdr-app-config.git
cd herdr-app-config
./install.sh
```

`install.sh` moves an existing `~/.config/herdr-app` to `~/.config/herdr-app.bak-<timestamp>`, copies `config/` in its place and adds a starting `shared.json`. Set `HERDR_APP_DIR` to install somewhere else. Restart Herdr when it's done.

To go back, delete `~/.config/herdr-app` and rename the backup.

## Update

```sh
git pull
./install.sh --update
```

`--update` copies `config/` over your install and keeps `data/`, `shared.json` and the Jira config. Files that exist in both get overwritten, so changes you made to these mods, layouts, `keys.json` or `settings.json` are lost. Copy a mod under a new name before editing it if you want to keep your changes across updates.

## What's in it

| Path | What |
|---|---|
| `config/mods/` | 33 mods, listed [below](#mods) |
| `config/layouts/` | `glass`, `glass-profile` (the default), `main`, `terminals`, `win98` |
| `config/themes/`, `backgrounds/`, `icons/`, `frame/` | Looks |
| `config/keys.json` | Key bindings. The `help` mod lists them (prefix + `?`) |
| `config/settings.json` | Fira Code and JetBrains Mono, 110% zoom, Kanagawa theme, telemetry off |
| `examples/shared.json` | Starting layout, side panels and agent launchers |
| `examples/jira-config.json` | Template for the Jira mod |

## Mods

Source says where a mod came from: `herdr` ships with the Herdr app, `derived` is a modified copy of a shipped mod, `added` is new in this repo. Needs is empty when the mod runs on Herdr alone.

| Mod | What it does | Source | Needs |
|---|---|---|---|
| `agents` | Sidebar list of running agents, grouped or by priority. Sub-agents roll up into their parent | herdr | |
| `agents-profile` | `agents` for the `glass-profile` layout | derived | |
| `assistant` | Today's calendar and a todo list | added | Assistant plugin, see below |
| `changes` | Uncommitted changes in the focused repo | herdr | git |
| `confirm` | "Are you sure?" dialog before destructive actions | herdr | |
| `docker` | Compose services of the focused repo, with a status bar toggle | added | Docker |
| `done-sound` | Plays the done sound when an agent finishes while you're watching it | added | |
| `files` | File browser for the focused pane's folder, with read-only previews | herdr | |
| `folder-name` | Dialog that names a sidebar folder | added | |
| `git` | Branches, pull requests and GitButler status for the focused repo | added | git. Optional: `gh` for pull requests, `but` for GitButler |
| `glass-spaces` | `spaces` for the glass layouts | derived | git |
| `help` | Filterable list of key bindings (prefix + `?`) | herdr | |
| `jira` | Jira issues for the project tied to the current space | added | Jira site, email and API token, see below |
| `k9s` | Pick a kubeconfig and open k9s in a new tab | added | k9s |
| `machine-add` | Add remote machines from `~/.ssh/config` | herdr | SSH, `herdr-core` on the remote |
| `menu` | Right-click menus for panes, tabs and spaces | herdr | |
| `new-menu` | New tab menu with agent launchers for each machine | herdr | |
| `pane` | Pane header: program icon, title, folder, agent status, split, zoom and close | herdr | |
| `peek` | Bar on top of a peeked sub-agent | herdr | |
| `picker` | Tab switcher. Spaces that need you come first | herdr | |
| `prompt` | Text input dialog | herdr | |
| `ralph` | Progress of a running `ralph-loop.sh` from its iteration logs | added | A `ralph-loop.sh` loop |
| `spaces` | Spaces sidebar: colored avatars, worktrees, branch ahead/behind | herdr | git |
| `tabs` | Tab bar. Unnamed tabs follow their agent's title | herdr | |
| `tabs-profile` | `tabs` that remembers the side panel per space. No layout uses it yet | derived | |
| `terminals-bar` | Top bar of the `terminals` layout | herdr | |
| `terminals-pane` | Pane header of the `terminals` layout | herdr | |
| `toast` | Look of notifications | herdr | |
| `wallpaper-sync` | Uses your macOS desktop picture as the layout background | added | macOS |
| `win98` | The whole Windows 98 layout: taskbar, Start menu, desktop, Minesweeper, Solitaire | herdr | |
| `workspace-chrome` | Sidebar frame that folds into a rail | herdr | |
| `workspace-status` | Status bar | herdr | |
| `worktree` | Create, open and remove git worktrees | herdr | git |

### Jira

Open the panel and fill in the form, or copy `examples/jira-config.json` to `~/.config/herdr-app/mods/jira/config.json` and edit it. The form saves the token in the macOS Keychain under `herdr-jira`; without Keychain it reads `~/.atlassian-token`. The `projects` map ties repo folders to Jira project keys, so the panel shows the board for the space you're in.

### Assistant

The panel reads `TODO.md` and `bin/agenda` from a Herdr plugin at `~/.config/herdr/plugins/local/assistant`. That plugin isn't part of this repo, so without it the panel stays empty. Hide it or point the paths at the top of `mods/assistant/main.js` somewhere else.

## Publishing your own

`export.sh` copies your live `~/.config/herdr-app` into `config/` and leaves out what shouldn't be public: runtime state, open workspace paths, your spaces and folders, caches, the Jira config with your email, and the `*.d.ts` editor type files. The list is in `export-exclude`. Put extra paths, such as a mod you'd rather keep to yourself, in `export-exclude.local`, which git ignores. The script also drops any layout block that points at a mod it left out.

Check `git diff` before you push. The exclude list covers known state files, not whatever a mod decides to write.

To cut a release, commit and push, then run `./release.sh v0.2.0`. It tags the commit and creates a GitHub release whose notes list the commits since the previous tag. It needs `gh`.

## License

Apache 2.0, see [LICENSE](LICENSE). Many mods started as the Herdr app's own defaults, also Apache 2.0; [NOTICE](NOTICE) lists them, along with the fonts in the Windows 98 mod, which keep their CC BY-SA licenses.

Contributors follow the [Code of Conduct](CODE_OF_CONDUCT.md).
