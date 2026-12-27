# DeepSeek Harness SSH Toolkit

[![CI](https://github.com/MaiwulanjiangMaiming/Deepseek-harness-SSH-toolkit/actions/workflows/ci.yml/badge.svg)](https://github.com/MaiwulanjiangMaiming/Deepseek-harness-SSH-toolkit/actions/workflows/ci.yml)
[![release](https://img.shields.io/github/v/release/MaiwulanjiangMaiming/Deepseek-harness-SSH-toolkit)](https://github.com/MaiwulanjiangMaiming/Deepseek-harness-SSH-toolkit/releases/latest)
[![license](https://img.shields.io/github/license/MaiwulanjiangMaiming/Deepseek-harness-SSH-toolkit)](https://github.com/MaiwulanjiangMaiming/Deepseek-harness-SSH-toolkit/blob/main/LICENSE)

Run DeepSeek Harness on a remote machine over SSH. Pick a folder there as the
workspace, and every tool call (shell, read, write, search) runs on that
host. DSH itself stays on your laptop.

[English](./README.md) · [中文](./README.zh.md)

![SSH settings page](./docs/images/settings.png)

**Contents:** [Highlights](#highlights) · [Quick start](#quick-start) ·
[Usage](#usage) · [Install](#install) · [How it works](#how-it-works) ·
[Limitations](#known-limitations) · [Troubleshooting](#troubleshooting) ·
[Development](#development) · [Contributing](#contributing)

## Highlights

- **Remote workspaces, not just remote shells.** The agent's `bash`, file and
  search calls run on the host; the Files sidebar, Terminal, uploads and
  background jobs follow the same workspace.
- **Bring your SSH config.** Import `~/.ssh/config` (including `config.d` and
  `Include`), use `ProxyJump` chains or `ProxyCommand`, and confirm host keys on
  first connection.
- **Workspace routing.** The seven tools retain their names. Read-only mode
  blocks remote Bash and file mutations. In workspace-write mode, the file tools
  restrict writes to workspace paths, but Bash has the SSH account's full permissions.
- **Built for current DSH.** Hosts live in the 0.2 storage domain, the settings
  page uses the 0.2 primitives, and the client speaks Typert. A small pool
  reconnects, writes files atomically and falls back to `exec` when SFTP is
  unavailable.

## Quick start

```bash
dsh plugin --profile desktop add github:MaiwulanjiangMaiming/Deepseek-harness-SSH-toolkit#v1.5.0
```

Fully quit and reopen DSH. Then open **Settings → SSH Connections**, import your
config or add a host, test the connection, and start a session on it.

![Empty state with import](./docs/images/empty.png)

## Usage

### Pick a remote workspace

Start a new session, choose the host, browse to a folder and select it. That
folder becomes the workspace; everything the agent runs happens there. Remote
workspace rows show an online/offline dot, a server icon and the host name.

The picker starts in the remote home, but it does not stop there: jump to any
absolute path, go straight to `/`, or step up to the parent directory. Paths are
checked on the remote before the picker enters them, and symlinks that point at
folders are treated as folders.

### Manage hosts

Settings → SSH Connections is where hosts are added, edited, tested and
removed. **Import from ~/.ssh/config** reads the file you already use, including
`config.d` and `Include` chains; entries without a `User` are flagged instead of
imported broken. Jump hosts work through `ProxyJump` references (with cycle
detection) or an OpenSSH-style `ProxyCommand`. Passwords are accepted but never
shown again; keys are recommended.

New hosts show a fingerprint on first connection; after that the plugin checks
`known_hosts`.

### Files, terminal, uploads and jobs

The Files sidebar browses the remote tree over SFTP. The Terminal opens a
remote shell with `ssh -tt`, following the same jump chain. Files you attach in
a remote workspace are written into that folder, and `run_in_background` jobs
run on the remote host. Deleting the workspace cleans up its local placeholder if it is empty.

## Requirements

- DSH 0.2.1-rc.4 or newer on the 0.2 line, 0.3.0-rc.5 or newer on the 0.3 line, or 0.4.0-rc.1 or newer on the 0.4 line
- Node.js 22 or newer
- A remote Linux or macOS host with `sshd`. File name search in the Files panel on DSH 0.3 and 0.4 also requires `rg` on the SSH host.
- Key auth (path or ssh-agent) or a password
- `ProxyJump` or `ProxyCommand` if the host sits behind a jump box

## Install

### From GitHub

```bash
dsh plugin --profile desktop add github:MaiwulanjiangMaiming/Deepseek-harness-SSH-toolkit#v1.5.0
```

### From a checkout

```bash
git clone https://github.com/MaiwulanjiangMaiming/Deepseek-harness-SSH-toolkit.git
dsh plugin --profile desktop add ./Deepseek-harness-SSH-toolkit
```

Use `--profile web` for a headless web setup. If pnpm reports
`ERR_PNPM_ADDING_TO_ROOT`, add `-w`. Fully restart DSH after installing.

The plugin is additive: local workspaces behave exactly as before. To remove it:

```bash
dsh plugin --profile desktop remove dsh-ssh-toolkit
```

### Updating

Starting with **1.4.13**, open **Settings → SSH Connections** and click
**Check for updates** at the bottom. Choose **Update to v…** to review the
release notes, source and commit. Save your work, finish remote jobs and
choose **Update now**. Quit and reopen DSH if prompted.

Opening the page checks GitHub's latest stable release with a six-hour cache.
A manual check refreshes it. Only installs from this repository pinned to a
release tag or full commit are eligible. DSH handles installation and
compatibility checks. Your SSH settings are preserved. A failed update checks
the installed version and attempts recovery when needed. If recovery fails,
reinstall the previous version from Plugins.

**Upgrading from 1.4.12 or earlier**, or from a version DSH has blocked,
requires one manual install. In
**Plugins → Add plugin**, enter
`github:MaiwulanjiangMaiming/Deepseek-harness-SSH-toolkit#v1.5.0`, or use
the following command. This also works without a plugin management service.

```bash
dsh plugin --profile desktop add github:MaiwulanjiangMaiming/Deepseek-harness-SSH-toolkit#v1.5.0
```

If the profile refuses to replace an installed copy, remove it first and add the
new one.

### If pnpm stops on build scripts

`ERR_PNPM_IGNORED_BUILDS` ("Ignored build scripts: cpu-features, ssh2") means
the profile has undecided build entries. Decide them explicitly and re-run the
install. `ssh2` works without the optional native addon, so `false` is the quick
path; `true` needs a C++ toolchain.

```yaml
allowBuilds:
  cpu-features: false
  ssh2: false
```

For a `link:` or checkout install, `git pull` in the checkout is the update; the
client bundle is read from disk on the next start.

## How it works

```
index.js              host entry: sshPool service, hosts domain, routing hook
client.js             Settings page (settings.section slot, Typert client)
cordis.patch.yml      profile bundle row
src/hosts/            domain.js (schema + storage), model.js (merge/redact),
                      config-scan.js (~/.ssh/config importer)
src/ssh/              pool.js (ssh2 pool, TOFU, reconnect), exec-fs.js
src/tools/            tool registration + bash/fs/search implementations
src/remote/           Typert contract + host service (settings-page RPC)
src/workspace/        router.js (placeholder paths), placeholder.js
src/jobs.js           remote background jobs
src/policy.js         sandbox fence
src/compat/           UI bridge: remote Files sidebar + terminal
test/                 387 tests (node:test)
```

Everything is in one small package: host entry, client bundle, tests and docs.
There is no monorepo to navigate.

Hosts are stored as records in the `dsh_ssh_hosts` storage domain
(`~/.dsh/storages/dsh_ssh_hosts.json`). The settings page talks to the host over
a small Typert remote (`ssh/listHosts`, `saveHost`, `deleteHost`,
`testConnection`, `scanSshConfig`, plus the remote-workspace calls), so no
settings namespace is exposed to the wire.

## Known limitations

- To disable the agent's remote Bash tool in all modes, set `enableRemoteBash: false`
  in the SSH Toolkit host plugin configuration. This leaves the interactive Terminal available.
  File path checks are lexical and do not resolve symlinks.
- Saving an existing file preserves ordinary permission bits. A server without
  atomic replacement support may reject an overwrite. The plugin leaves the
  original in place. File ownership, ACLs and extended attributes may change.
- Changing the host, port or username requires re-entering a saved password.
  New calls use the updated destination. Already running jobs stay on the old one.
- Foreground Bash keeps the last 1 MiB across stdout and stderr. Timeout or
  cancellation requests TERM on the individual SSH channel. Remote signal
  handling depends on the SSH server.

- Passwords are stored **in plaintext** in `dsh_ssh_hosts.json` (the same
  trade-off as upstream). Prefer keys; the private key itself is never copied.
- Terminal jump chains use the local `ssh -J`, so hop credentials come from your
  system ssh config/agent. The stored password applies to the target only.
- `ProxyCommand` runs a local `/bin/sh` command from your host configuration,
  the same trust model as OpenSSH. It is never executed for a host you did not
  configure.
- Remote `grep` uses GNU grep, so ignore rules differ slightly from `rg`.
- Windows remotes are not supported.
- The Files header still shows the local placeholder path (reads and writes go
  to the remote path); the terminal uses the local `ssh` client.
- Uploads write into the remote workspace; the attachment card still references
  the local staged copy for the model.

## Troubleshooting

**Connection test fails.** Check host, port and user; confirm `sshd` runs and the
port is reachable. Keys must be `600`, and paths should avoid spaces. A desktop
app launched from Finder may lack `SSH_AUTH_SOCK`; the plugin then falls back to
`~/.ssh/id_ed25519` → `id_ecdsa` → `id_rsa`. Set an explicit key path if neither
is available.

**Files sidebar stays on "Reading…".** Confirm the plugin loaded with the
profile (restart DSH), and that the directory exists and is readable. The panel
polls metadata every 3s, so a slow link takes a moment on first load.

**Terminal asks for a password or a host-key confirmation.** It is a plain local
`ssh -tt`; OpenSSH handles auth. Key/agent auth does not prompt. The terminal's
`known_hosts` is the system one. The plugin uses the same default file unless
you configure a custom known-hosts path.

**Does opening a huge file download all of it?** No. Text previews fetch the
current page with a remote `awk` window (falling back to a 32 MB-capped full
read). Image and PDF range requests fetch the requested bytes. Whole-file
previews and individual ranges are capped at 32 MiB by default.

**Where does an uploaded file go?** Into the remote workspace root, with
collision-safe names (`report (1).pdf`). A local staged copy is kept for the
model's attachment card. Uploads are buffered in memory and capped at 256 MiB.

## Development

```bash
pnpm install
pnpm test          # node --test test/*.test.js
pnpm selfcheck     # validates the client bundle + Typert descriptors
```

The client bundle is hand-authored (`client.js`) and mirrors the Typert
contract in `src/remote/contract.js`; `pnpm selfcheck` fails if the two drift.

## Contributing

Choose **Send feedback ↗** at the bottom of **Settings → SSH Connections** to
[open a GitHub issue](https://github.com/MaiwulanjiangMaiming/Deepseek-harness-SSH-toolkit/issues/new)
for a bug or a suggestion. The link includes no settings or logs. Pull requests are welcome too.

For bug reports, include the DSH version, plugin version and remote OS. Issues
are public. Remove passwords, private keys and internal addresses from text and
screenshots before posting.

## License

MIT, see [LICENSE](./LICENSE). Original work Copyright (c) 2026 dsh-ssh;
this continuation Copyright (c) 2026 Maiwulanjiang Maiming.
