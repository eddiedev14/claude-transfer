"""claude-transfer inventory (runs on the source, and locally on the destination).

Python 3.8+, standard library only. Sent over stdin: `ssh host python3 -I - [args]`.
Prints ONE JSON document to stdout (spec 5.2).

Arguments:
  --sizes            also compute project sizes (slow; off by default)
  --exclude PATTERN  exclusion pattern for sizeBytesExcluded (repeatable)

Security rules (spec 5.2, CLAUDE.md invariants):
  * From ~/.claude.json only the keys `projects` and `mcpServers` are ever read.
    oauthAccount, userID, machineID and tokens never leave this process.
  * .credentials.json is never opened.
  * MCP definitions are redacted HERE, before anything goes out on the network.
"""
import fnmatch
import hashlib
import json
import os
import re
import subprocess
import sys
from urllib.parse import urlsplit, urlunsplit

SCHEMA = 1
SECRET_RE = re.compile(r"key|token|secret|password|auth", re.IGNORECASE)
HEADER_ARG_RE = re.compile(r"^([A-Za-z0-9_-]+)\s*:\s*(\S.*)$")  # "Authorization: Bearer x"
GIT_TIMEOUT = 15
MAX_CWD_LINES = 50


def home_dir():
    return os.path.normpath(os.environ.get("HOME") or os.path.expanduser("~"))


HOME = home_dir()
CLAUDE_DIR = os.path.join(HOME, ".claude")


# --------------------------------------------------------------------------- io

def read_json(path):
    try:
        with open(path, "r", encoding="utf-8") as handle:
            return json.load(handle)
    except (OSError, ValueError):
        return None


def tilde(path):
    """Absolute path under HOME -> '~/...' form."""
    if path == HOME:
        return "~"
    if path.startswith(HOME + "/"):
        return "~" + path[len(HOME):]
    return path


def encode_project_dir(path):
    """Claude Code's project directory name: [^A-Za-z0-9-] -> '-'.

    Claude Code is JavaScript, which counts UTF-16 code units, so a character
    outside the BMP becomes two dashes. Matches src/core/paths.ts.
    """
    out = []
    for ch in path:
        if ch == "-" or ("0" <= ch <= "9") or ("a" <= ch <= "z") or ("A" <= ch <= "Z"):
            out.append(ch)
        else:
            out.append("--" if ord(ch) > 0xFFFF else "-")
    return "".join(out)


# ------------------------------------------------------------------------ hashes

def hash_file_into(digest, path):
    with open(path, "rb") as handle:
        while True:
            chunk = handle.read(1 << 20)
            if not chunk:
                break
            digest.update(chunk)


def hash_tree(root):
    """sha256 over (relative path + content) of the sorted files under root.

    Symlinks inside the tree are hashed by their literal target.
    """
    digest = hashlib.sha256()
    entries = []
    for current, dirs, files in os.walk(root, followlinks=False):
        dirs.sort()
        for name in sorted(files + [d for d in dirs if os.path.islink(os.path.join(current, d))]):
            entries.append(os.path.join(current, name))
    entries.sort(key=lambda p: os.path.relpath(p, root).replace(os.sep, "/"))
    for full in entries:
        rel = os.path.relpath(full, root).replace(os.sep, "/")
        digest.update(rel.encode("utf-8", "surrogateescape") + b"\0")
        try:
            if os.path.islink(full):
                digest.update(b"link:" + os.readlink(full).encode("utf-8", "surrogateescape"))
            else:
                hash_file_into(digest, full)
        except OSError:
            digest.update(b"unreadable")
        digest.update(b"\0")
    return digest.hexdigest()


def hash_single_file(path):
    digest = hashlib.sha256()
    digest.update(os.path.basename(path).encode("utf-8", "surrogateescape") + b"\0")
    try:
        hash_file_into(digest, path)
    except OSError:
        return None
    return digest.hexdigest()


# ------------------------------------------------------------------------ skills

def load_skill_lock():
    data = read_json(os.path.join(HOME, ".agents", ".skill-lock.json"))
    if isinstance(data, dict):
        skills = data.get("skills")
        if isinstance(skills, dict):
            return skills
    return {}


def collect_skills():
    root = os.path.join(CLAUDE_DIR, "skills")
    lock = load_skill_lock()
    result = []
    try:
        names = sorted(os.listdir(root))
    except OSError:
        return result
    for name in names:
        if name == "synced" or name.startswith("."):
            continue
        full = os.path.join(root, name)
        entry = {"name": name, "kind": "dir", "linkTarget": None, "resolvedPath": None, "hash": None}
        if os.path.islink(full):
            entry["kind"] = "symlink"
            try:
                entry["linkTarget"] = os.readlink(full)
            except OSError:
                pass
            if os.path.isdir(full):
                entry["resolvedPath"] = os.path.realpath(full)
                entry["hash"] = hash_tree(full)
        elif os.path.isdir(full):
            entry["resolvedPath"] = full
            entry["hash"] = hash_tree(full)
        else:
            continue  # loose files in skills/ are not skills
        lock_entry = lock.get(name)
        entry["lock"] = lock_entry if isinstance(lock_entry, dict) else None
        result.append(entry)
    return result


# ------------------------------------------------------------------------ config

CONFIG_FILES = ["CLAUDE.md", "settings.json", "keybindings.json"]
CONFIG_DIRS = ["agents", "commands", "output-styles"]


def file_info(path):
    try:
        st = os.stat(path)
    except OSError:
        return None
    return {
        "path": tilde(path),
        "hash": hash_single_file(path),
        "size": st.st_size,
        "mtime": round(st.st_mtime, 3),
    }


def collect_config_files():
    files = []
    for name in CONFIG_FILES:
        path = os.path.join(CLAUDE_DIR, name)
        if os.path.isfile(path):
            info = file_info(path)
            if info:
                files.append(info)
    for dirname in CONFIG_DIRS:
        base = os.path.join(CLAUDE_DIR, dirname)
        for current, dirs, names in os.walk(base, followlinks=False):
            dirs.sort()
            for name in sorted(names):
                path = os.path.join(current, name)
                if os.path.isfile(path):
                    info = file_info(path)
                    if info:
                        files.append(info)
    return files


def iter_command_strings(settings):
    """`command` strings under hooks.* and statusLine (spec 7.4.3)."""
    found = []

    def walk(node):
        if isinstance(node, dict):
            command = node.get("command")
            if isinstance(command, str):
                found.append(command)
            for value in node.values():
                walk(value)
        elif isinstance(node, list):
            for value in node:
                walk(value)

    if isinstance(settings, dict):
        walk(settings.get("hooks"))
        status_line = settings.get("statusLine")
        if isinstance(status_line, dict) and isinstance(status_line.get("command"), str):
            found.append(status_line["command"])
    return found


HOME_PATH_RE = re.compile(
    r"(?:~|\$HOME|\$\{HOME\}|" + re.escape(HOME) + r")/[^\s\"'`;|&<>()]+"
)


def collect_hook_scripts(settings):
    scripts = set()
    for command in iter_command_strings(settings):
        for match in HOME_PATH_RE.findall(command):
            candidate = match.rstrip(".,:")
            if candidate.startswith("~/"):
                absolute = HOME + candidate[1:]
            elif candidate.startswith("${HOME}/"):
                absolute = HOME + candidate[7:]
            elif candidate.startswith("$HOME/"):
                absolute = HOME + candidate[5:]
            else:
                absolute = candidate
            if os.path.isfile(absolute):
                scripts.add(tilde(absolute))
    return sorted(scripts)


# ------------------------------------------------------------------ MCP redaction

def is_secret_name(name):
    return bool(SECRET_RE.search(name))


def redact_url(url, label, redacted):
    """Empty secret-named query params and any password in the userinfo."""
    try:
        parts = urlsplit(url)
    except ValueError:
        return url
    changed = False
    netloc = parts.netloc
    if "@" in netloc:
        userinfo, _, hostport = netloc.rpartition("@")
        if ":" in userinfo:
            user, _, password = userinfo.partition(":")
            if password:
                netloc = user + ":@" + hostport
                redacted.append(label + ".password")
                changed = True
    query = parts.query
    if query:
        pairs = []
        for pair in query.split("&"):
            name, sep, value = pair.partition("=")
            if sep and value and is_secret_name(name):
                pairs.append(name + "=")
                redacted.append(label + "." + name)
                changed = True
            else:
                pairs.append(pair)
        query = "&".join(pairs)
    if not changed:
        return url
    return urlunsplit((parts.scheme, netloc, parts.path, query, parts.fragment))


def redact_args(args, redacted):
    """Blank the value after a secret-named flag, and `NAME=value` forms."""
    out = []
    previous_flag = None
    for index, arg in enumerate(args):
        if not isinstance(arg, str):
            out.append(arg)
            previous_flag = None
            continue
        if previous_flag is not None and not arg.startswith("-"):
            out.append("")
            redacted.append("args." + previous_flag)
            previous_flag = None
            continue
        previous_flag = None
        if arg.startswith("-") and "=" not in arg:
            if is_secret_name(arg):
                previous_flag = arg
            out.append(arg)
            continue
        if arg.startswith("http://") or arg.startswith("https://"):
            out.append(redact_url(arg, "args[%d]" % index, redacted))
            continue
        if "=" in arg:
            name, _, value = arg.partition("=")
            if value and is_secret_name(name):
                out.append(name + "=")
                redacted.append("args." + name)
                continue
        header = HEADER_ARG_RE.match(arg)
        if header and is_secret_name(header.group(1)):
            out.append(header.group(1) + ": ")
            redacted.append("args." + header.group(1))
            continue
        out.append(arg)
    return out


def redact_mcp_server(server):
    """Returns a redacted copy of one MCP server definition plus `_redacted`."""
    if not isinstance(server, dict):
        return {"_redacted": []}
    result = {}
    redacted = []
    for key, value in server.items():
        if key in ("env", "headers"):
            if isinstance(value, dict):
                result[key] = {}
                for name in value:
                    result[key][name] = ""
                    redacted.append(key + "." + name)
            else:
                result[key] = {}
        elif key == "args" and isinstance(value, list):
            result[key] = redact_args(value, redacted)
        elif key == "url" and isinstance(value, str):
            result[key] = redact_url(value, "url", redacted)
        elif isinstance(value, str) and value and is_secret_name(key):
            # Unknown top-level field named like a secret (apiKey, token...).
            result[key] = ""
            redacted.append(key)
        else:
            result[key] = value
    result["_redacted"] = redacted
    return result


# ---------------------------------------------------------------------- projects

def read_claude_json_parts():
    """Only `projects` keys and `mcpServers` are taken; nothing else is kept."""
    data = read_json(os.path.join(HOME, ".claude.json"))
    if not isinstance(data, dict):
        return [], {}
    projects = data.get("projects")
    servers = data.get("mcpServers")
    project_paths = [k for k in projects.keys()] if isinstance(projects, dict) else []
    mcp = {}
    if isinstance(servers, dict):
        for name, definition in servers.items():
            mcp[name] = redact_mcp_server(definition)
    return project_paths, mcp


def first_cwds(jsonl_path):
    """cwd values found in the first lines of one session file."""
    cwds = []
    try:
        with open(jsonl_path, "rb") as handle:
            for number, line in enumerate(handle):
                if number >= MAX_CWD_LINES:
                    break
                if b'"cwd"' not in line:
                    continue
                try:
                    obj = json.loads(line)
                except ValueError:
                    continue
                cwd = obj.get("cwd") if isinstance(obj, dict) else None
                if isinstance(cwd, str) and cwd.startswith("/"):
                    cwds.append(cwd)
                    break  # one per file is enough
    except OSError:
        pass
    return cwds


def count_lines(path):
    total = 0
    try:
        with open(path, "rb") as handle:
            last = b"\n"
            while True:
                chunk = handle.read(1 << 20)
                if not chunk:
                    break
                total += chunk.count(b"\n")
                last = chunk[-1:]
            if last != b"\n":
                total += 1
    except OSError:
        pass
    return total


def scan_project_dirs():
    """{encoded dir name: set of cwd}, from the session files (names are never decoded)."""
    root = os.path.join(CLAUDE_DIR, "projects")
    result = {}
    try:
        names = sorted(os.listdir(root))
    except OSError:
        return result
    for name in names:
        directory = os.path.join(root, name)
        if not os.path.isdir(directory):
            continue
        cwds = set()
        try:
            files = sorted(os.listdir(directory))
        except OSError:
            continue
        for filename in files:
            if filename.endswith(".jsonl"):
                for cwd in first_cwds(os.path.join(directory, filename)):
                    cwds.add(os.path.normpath(cwd))
        result[name] = cwds
    return result


def run_git(path, *args):
    env = dict(os.environ)
    env["GIT_OPTIONAL_LOCKS"] = "0"  # `git status` must not touch the source repo
    env["GIT_TERMINAL_PROMPT"] = "0"
    try:
        proc = subprocess.run(
            ["git", "-C", path] + list(args),
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            timeout=GIT_TIMEOUT,
            env=env,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if proc.returncode != 0:
        return None
    return proc.stdout.decode("utf-8", "replace").strip()


def git_info(path):
    head = run_git(path, "rev-parse", "HEAD")
    branch = run_git(path, "rev-parse", "--abbrev-ref", "HEAD")
    status = run_git(path, "status", "--porcelain=v1")
    remotes = run_git(path, "remote")
    ahead = behind = 0
    counts = run_git(path, "rev-list", "--left-right", "--count", "HEAD...@{upstream}")
    if counts:
        pieces = counts.split()
        if len(pieces) == 2:
            ahead, behind = int(pieces[0]), int(pieces[1])
    return {
        "branch": branch,
        "head": head,
        "dirty": bool(status),
        "ahead": ahead,
        "behind": behind,
        "hasRemote": bool(remotes),
    }


def is_excluded(rel_path, name, patterns):
    for pattern in patterns:
        if "/" in pattern:
            if rel_path == pattern or rel_path.endswith("/" + pattern):
                return True
        elif fnmatch.fnmatch(name, pattern):
            return True
    return False


def tree_size(root, patterns):
    total = 0
    for current, dirs, files in os.walk(root, followlinks=False):
        rel_dir = os.path.relpath(current, root).replace(os.sep, "/")
        kept = []
        for d in dirs:
            rel = d if rel_dir == "." else rel_dir + "/" + d
            if not is_excluded(rel, d, patterns):
                kept.append(d)
        dirs[:] = kept
        for name in files:
            rel = name if rel_dir == "." else rel_dir + "/" + name
            if is_excluded(rel, name, patterns):
                continue
            try:
                total += os.lstat(os.path.join(current, name)).st_size
            except OSError:
                pass
    return total


def session_info(directory):
    sessions = []
    try:
        names = sorted(os.listdir(directory))
    except OSError:
        return sessions
    for name in names:
        if not name.endswith(".jsonl"):
            continue
        path = os.path.join(directory, name)
        try:
            st = os.stat(path)
        except OSError:
            continue
        sessions.append({
            "id": name[:-len(".jsonl")],
            "bytes": st.st_size,
            "mtime": round(st.st_mtime, 3),
            "lines": count_lines(path),
        })
    return sessions


def hash_content(path):
    digest = hashlib.sha256()
    try:
        hash_file_into(digest, path)
    except OSError:
        return None
    return digest.hexdigest()


def memory_files(directory):
    """[{name (relative to memory/), hash}] sorted by name."""
    base = os.path.join(directory, "memory")
    found = []
    for current, dirs, files in os.walk(base, followlinks=False):
        dirs.sort()
        for name in sorted(files):
            full = os.path.join(current, name)
            rel = os.path.relpath(full, base).replace(os.sep, "/")
            found.append({"name": rel, "hash": hash_content(full)})
    found.sort(key=lambda item: item["name"])
    return found


def has_git(path):
    return os.path.exists(os.path.join(path, ".git"))  # dir, or file for worktrees


def collect_projects(claude_json_paths, with_sizes, excludes):
    dirs = scan_project_dirs()
    by_cwd = {}
    for name, cwds in dirs.items():
        for cwd in cwds:
            by_cwd.setdefault(cwd, []).append(name)

    candidates = set(os.path.normpath(p) for p in claude_json_paths if isinstance(p, str) and p.startswith("/"))
    candidates.update(by_cwd.keys())

    projects = []
    for path in sorted(candidates):
        if not os.path.isdir(path) or not has_git(path):
            continue
        encoded = encode_project_dir(path)
        owners = sorted(by_cwd.get(path, []))
        if encoded in owners:
            directory_name = encoded
        elif owners:
            directory_name = owners[0]
        elif os.path.isdir(os.path.join(CLAUDE_DIR, "projects", encoded)):
            directory_name = encoded
        else:
            directory_name = None
        directory = os.path.join(CLAUDE_DIR, "projects", directory_name) if directory_name else None
        memory = memory_files(directory) if directory else []
        project = {
            "path": path,
            "encodedDir": directory_name,
            "exists": True,
            "isGit": True,
            "git": git_info(path),
            "sessions": session_info(directory) if directory else [],
            "hasMemory": len(memory) > 0,
            "memoryFiles": len(memory),
            "memory": memory,
            "sizeBytes": None,
            "sizeBytesExcluded": None,
        }
        if with_sizes:
            project["sizeBytes"] = tree_size(path, [])
            project["sizeBytesExcluded"] = tree_size(path, excludes)
        projects.append(project)
    return projects


# ------------------------------------------------------------------------- misc

def version_key(name):
    return tuple(int(p) if p.isdigit() else 0 for p in re.split(r"[.\-+]", name))


def claude_version():
    """Read from the install layout; `claude` is never executed on the source."""
    versions_dir = os.path.join(HOME, ".local", "share", "claude", "versions")
    try:
        names = [n for n in os.listdir(versions_dir) if re.match(r"^\d+\.\d+", n)]
    except OSError:
        names = []
    if names:
        return sorted(names, key=version_key)[-1]
    link = os.path.join(HOME, ".local", "bin", "claude")
    if os.path.islink(link):
        base = os.path.basename(os.readlink(link))
        if re.match(r"^\d+\.\d+", base):
            return base
    return None


def parse_args(argv):
    sizes = False
    excludes = []
    index = 0
    while index < len(argv):
        arg = argv[index]
        if arg == "--sizes":
            sizes = True
        elif arg == "--exclude" and index + 1 < len(argv):
            index += 1
            excludes.append(argv[index])
        index += 1
    return sizes, excludes


def build_inventory(with_sizes, excludes):
    settings = read_json(os.path.join(CLAUDE_DIR, "settings.json"))
    if not isinstance(settings, dict):
        settings = None
    enabled = settings.get("enabledPlugins") if settings else None
    claude_json_paths, mcp_servers = read_claude_json_parts()
    plugins_dir = os.path.join(CLAUDE_DIR, "plugins")
    return {
        "schema": SCHEMA,
        "home": HOME,
        "claudeVersion": claude_version(),
        "skills": collect_skills(),
        "plugins": {
            "marketplaces": read_json(os.path.join(plugins_dir, "known_marketplaces.json")) or {},
            "installed": read_json(os.path.join(plugins_dir, "installed_plugins.json")),
            "enabled": enabled if isinstance(enabled, dict) else {},
        },
        "config": {
            "files": collect_config_files(),
            "settings": settings,
            "hookScripts": collect_hook_scripts(settings),
        },
        "mcpServers": mcp_servers,
        "projects": collect_projects(claude_json_paths, with_sizes, excludes),
    }


def main():
    with_sizes, excludes = parse_args(sys.argv[1:])
    inventory = build_inventory(with_sizes, excludes)
    sys.stdout.write(json.dumps(inventory, ensure_ascii=True, sort_keys=False))
    sys.stdout.write("\n")


if __name__ == "__main__":
    main()
