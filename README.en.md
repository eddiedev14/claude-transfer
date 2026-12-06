# claude-transfer

[Versión en español](README.md)

`claude-transfer` replicates the Claude Code environment of one machine (the **source**) on the machine where you run it (the **destination**), over SSH and rsync on your local network. It has a terminal UI with a mascot, **Ferry**, plus plain commands for scripts. The interface text is in Spanish.

The use case: one computer has a complete Claude Code setup (skills, plugins, `CLAUDE.md`, settings, repos with their memory and sessions) and another is out of date. Run `claude-transfer` on the out-of-date one; it connects to the complete one and pulls what you pick. Afterwards, `claude --resume` on the destination opens the session you started on the source.

## What is and is not synced

**Synced:** skills (`~/.claude/skills/`, `~/.agents/` and its lock file), plugins (reinstalled through the `claude` CLI), `CLAUDE.md` and settings (`settings.json` merged, `keybindings.json`, `agents/`, `commands/`, `output-styles/`, hook scripts, user-scope MCP servers **without secrets**), and git repos with their Claude Code sessions, subagents, tool results and memory.

**Never synced:** `~/.claude/.credentials.json`; `oauthAccount`, `userID`, `machineID` and tokens from `~/.claude.json` (that file is only read, never copied or hand-edited); MCP `env` and `headers` values (blanked on the source before leaving it); `settings.local.json`; claude.ai-synced skills; history, caches and telemetry.

Writes are a **safe merge**: it adds and updates, and **never deletes** anything that exists only on the destination. Every file about to be overwritten is backed up first.

## Requirements

- **Destination:** Linux, Node.js 20+, `ssh`, `rsync`; `git` for repos; the `claude` CLI for plugins and MCP; optionally `npm`, `pnpm`, `yarn`, `bun`, `uv` or `poetry` to reinstall dependencies.
- **Source:** `openssh-server`, `rsync`, `git` and `python3` 3.8+. Nothing of this tool is installed there. On Debian/Ubuntu/Mint: `sudo apt install -y openssh-server rsync git python3`.

## Install

```bash
git clone <repository-url> claude-transfer
cd claude-transfer
npm install
npm run build
npm install -g .
```

## Basic use

```bash
claude-transfer init                  # first-run wizard: host, SSH key, requirements check
claude-transfer                       # menu
claude-transfer status [--json]       # read-only diff
claude-transfer sync skills|plugins|config|repos [--dry-run] [--yes] [--only a,b] [--force] [--source alias]
claude-transfer sync repos --repo <source-path>[=<destination-path>] [--deps | --no-deps]
```

Every sync builds a **plan** (add / update / skip with reason / divergent), shows it, and only writes after you confirm. `--dry-run` prints the plan and stops. Exit codes: `0` ok, `1` error, `2` aborted, `3` blocked (Claude Code is open on the destination, or no config), `4` SSH failure.

For repos, Ferry suggests the same path on the destination (with `$HOME` translated) and you can choose another one; if the path changes, absolute paths inside sessions and memory are rewritten so `claude --resume` works. A repo whose destination has work the source lacks is flagged **divergent** and skipped unless you force it (`--force` or the menu), always with a backup. After copying, Ferry offers to reinstall dependencies according to the lockfiles it finds; with `--yes` nothing is installed unless you add `--deps`.

Write operations are blocked while Claude Code is running on the destination.

## Security and privacy

- It only talks to the source you configured, over SSH. No telemetry, no third-party services.
- Credentials and account identity are never copied. MCP secrets are redacted on the source.
- Nothing is deleted on the destination and rsync never gets `--delete`. Backups live in `~/.local/share/claude-transfer/backups/` with mode 700. They can contain `.env` files and other secrets, so review them before deleting or sharing.
- `claude` is always called with stdin closed and a timeout.

## Known limitations

- Claude Code's on-disk format is internal and can change between versions; Ferry ignores unknown keys and warns when source and destination versions differ. Verified with 2.1.337.
- Only `github` plugin marketplaces were verified; other types are skipped with a notice.
- Editing an **untracked** file on the destination after a sync is not detected as local work (a backup is still made before overwriting).
- rsync compares whole-second mtimes and sizes.
- Project entries in `~/.claude.json` are not transferred, so Claude Code asks you to trust each folder the first time you open it on the destination.

## Uninstall

```bash
npm uninstall -g claude-transfer
rm -rf ~/.config/claude-transfer ~/.local/state/claude-transfer ~/.cache/claude-transfer
rm -rf ~/.local/share/claude-transfer   # backups: review first
```

## License

MIT. See [LICENSE](LICENSE).
