# herdr-app-config

![herdr-app-config: 33 mods, 5 layouts, one install script](art/banner.svg)

A ready-made Herdr app setup: 33 mods, five layouts, themes, key bindings and settings. Run one script and Herdr looks and works like this.

Tested on macOS. Some mods call macOS tools (`security`, `open`), so expect rough edges on Linux.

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

## What's in it

| Path | What |
|---|---|
| `config/mods/` | Panels, sidebars, dialogs and overlays: agents, spaces, tabs, git, files, changes, docker, jira, assistant, k9s, worktrees, a Windows 98 theme and more |
| `config/layouts/` | `glass`, `glass-profile` (the default), `main`, `terminals`, `win98` |
| `config/themes/`, `backgrounds/`, `icons/`, `frame/` | Looks |
| `config/keys.json` | Key bindings. The `help` mod lists them (prefix + `?`) |
| `config/settings.json` | Fira Code and JetBrains Mono, 110% zoom, Kanagawa theme, telemetry off |
| `examples/shared.json` | Starting layout, side panels and agent launchers |
| `examples/jira-config.json` | Template for the Jira mod |

## Mods that need setup

Most mods work out of the box. These don't:

`jira` needs your Atlassian site, email and an API token. Open the panel and fill in the form, or copy `examples/jira-config.json` to `~/.config/herdr-app/mods/jira/config.json` and edit it. The form saves the token in the macOS Keychain under `herdr-jira`; without Keychain it reads `~/.atlassian-token`. The `projects` map ties repo folders to Jira project keys, so the panel shows the board for the space you're in.

`assistant` shows today's calendar and a todo list from a Herdr plugin at `~/.config/herdr/plugins/local/assistant` (`TODO.md` and `bin/agenda`). That plugin isn't part of this repo, so without it the panel stays empty. Hide it or point the paths at the top of `mods/assistant/main.js` somewhere else.

`docker` and `k9s` need Docker and k9s installed.

`machine-add` adds remote machines from `~/.ssh/config`. The remote needs `herdr-core`.

## Publishing your own

`export.sh` copies your live `~/.config/herdr-app` into `config/` and leaves out what shouldn't be public: runtime state, open workspace paths, your spaces and folders, caches, the Jira config with your email, and the `*.d.ts` editor type files. The list is in `export-exclude`. Put extra paths, such as a mod you'd rather keep to yourself, in `export-exclude.local`, which git ignores. The script also drops any layout block that points at a mod it left out.

Check `git diff` before you push. The exclude list covers known state files, not whatever a mod decides to write.
