#!/usr/bin/env python3
#
# This file is part of Cockpit ZFS Manager.
#
# Cockpit ZFS Manager is free software; you can redistribute it and/or modify it
# under the terms of the GNU Lesser General Public License as published by the
# Free Software Foundation; either version 3 of the License, or (at your option)
# any later version.
#
# Rsync and cloud sync task runner. Uses only the Python standard library, rsync, rclone, ssh
# and systemd.
#
# Tasks live in /etc/cockpit/zfs/backup.json and are edited by the ZFS Backup page:
#
#   rsync   copy a directory to or from another system with rsync, over SSH (with the
#           replication SSH key) or to an rsync daemon module
#   cloud   copy, sync or move a directory to or from a bucket with rclone: Amazon S3 and
#           S3-compatible storage, Backblaze B2 or Azure Blob Storage, optionally encrypted
#
# Secrets (cloud keys, rsync module passwords, encryption passwords) are kept apart in
# /etc/cockpit/zfs/backup.secrets.json, readable only by root. The page never reads them: it
# saves them through this script and gets back only the parts that are not secret. rclone gets
# its configuration through environment variables, so no secret is on a command line.
#
# Each scheduled task gets a systemd timer that starts cockpit-zfs-backup@<id>.service, which
# runs "zfs-backup.py run <id>".
#
# Commands (print JSON or plain text and exit non-zero on failure):
#   run <id> [--dry-run]       run a task in the foreground (what the systemd service does)
#   start <id> [--dry-run]     start a task in the background through systemd
#   stop <id>                  stop a running task
#   sync                       write and (re)enable the systemd units for the configuration
#   status                     print the state, last run and next run of every task as JSON
#   log <id>                   print the log of the task's last run
#   credentials                print the cloud credentials without their secrets
#   credential-save            add or change a credential, JSON on standard input
#   credential-delete <id>     delete a credential that no task uses
#   credential-test            check a credential (JSON on standard input) and list its buckets
#   task-secret <id>           set a task's secrets, JSON on standard input
#   task-secret-status         print which tasks have which secrets set, without the values
#   test-rsync                 check an rsync destination, JSON on standard input
#   check-calendar <expr>      validate a systemd OnCalendar expression

import datetime
import fcntl
import importlib.util
import json
import os
import re
import select
import shlex
import shutil
import signal
import subprocess
import sys
import time

CONFIG_PATH = "/etc/cockpit/zfs/backup.json"
SECRETS_PATH = "/etc/cockpit/zfs/backup.secrets.json"
STATE_DIR = "/var/lib/cockpit-zfs-manager/backup"
LOCK_DIR = "/run/cockpit-zfs-manager"
UNIT_DIR = "/etc/systemd/system"
UNIT_PREFIX = "cockpit-zfs-backup"
SERVICE_TEMPLATE = UNIT_PREFIX + "@.service"
DRY_RUN_UNIT_PREFIX = UNIT_PREFIX + "-dryrun-"
SNAPSHOT_PREFIX = "cockpit-backup"
HISTORY_LENGTH = 20
LOG_LIMIT = 4 * 1024 * 1024  # Keep a runaway log from filling the disk

TASK_ID_RE = re.compile(r"^[a-z0-9]{1,32}$")
HOST_RE = re.compile(r"^[A-Za-z0-9._:\[\]-]+$")
USER_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9._-]*$")
MODULE_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")
BUCKET_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$")
STORAGE_CLASS_RE = re.compile(r"^[A-Z_]{1,40}$")
REGION_RE = re.compile(r"^[A-Za-z0-9._-]{0,64}$")
ENDPOINT_RE = re.compile(r"^(https?://)?[A-Za-z0-9._:\[\]-]+(/[A-Za-z0-9._~/-]*)?$")
ACCOUNT_RE = re.compile(r"^[A-Za-z0-9._-]{1,200}$")

S3_PROVIDERS = {
    "AWS": "Amazon S3",
    "Wasabi": "Wasabi",
    "Cloudflare": "Cloudflare R2",
    "DigitalOcean": "DigitalOcean Spaces",
    "Minio": "MinIO",
    "Ceph": "Ceph",
    "Other": "Other S3-compatible",
}
PROVIDERS = ("s3", "b2", "azureblob")
SECRET_FIELDS = {"s3": ("secretAccessKey",), "b2": ("key",), "azureblob": ("key",)}

RSYNC_OPTIONS = ("archive", "recursive", "times", "compress", "delete", "permissions", "xattrs", "acls",
                 "hardlinks", "delayUpdates", "sparse", "numericIds")


class TaskError(Exception):
    pass


class Aborted(Exception):
    pass


def load_replication():
    """The replication runner owns the SSH key, the schedule presets and the systemd helpers."""
    path = os.path.join(os.path.dirname(os.path.dirname(os.path.realpath(__file__))), "replication", "zfs-replicate.py")
    spec = importlib.util.spec_from_file_location("zfs_replicate", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


repl = load_replication()


# ---------------------------------------------------------------------------- helpers

now_iso = repl.now_iso
read_json = repl.read_json
write_if_changed = repl.write_if_changed
usec_to_iso = repl.usec_to_iso
format_bytes = repl.format_bytes


def write_json(path, data, mode=0o644):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, mode)
    with os.fdopen(fd, "w") as f:
        os.fchmod(f.fileno(), mode)
        json.dump(data, f, indent=2)
        f.write("\n")
    os.replace(tmp, path)


def systemctl(*args, check=True):
    try:
        return repl.systemctl(*args, check=check)
    except repl.TaskError as error:
        raise TaskError(str(error))


def check_calendar(expression):
    try:
        return repl.check_calendar(expression)
    except repl.TaskError as error:
        raise TaskError(str(error))


def calendar_for(task):
    try:
        return repl.calendar_for(task)
    except repl.TaskError as error:
        raise TaskError(str(error))


def load_config():
    config = read_json(CONFIG_PATH, {})
    tasks = config.get("tasks") if isinstance(config, dict) else None
    return tasks if isinstance(tasks, list) else []


def find_task(task_id):
    if not TASK_ID_RE.match(task_id or ""):
        raise TaskError("Invalid task id: " + str(task_id))
    for task in load_config():
        if isinstance(task, dict) and task.get("id") == task_id:
            return task
    raise TaskError("Backup task not found: " + task_id)


def load_secrets():
    secrets = read_json(SECRETS_PATH, {})
    if not isinstance(secrets, dict):
        secrets = {}
    for key in ("credentials", "tasks"):
        if not isinstance(secrets.get(key), dict):
            secrets[key] = {}
    return secrets


def save_secrets(secrets):
    write_json(SECRETS_PATH, secrets, mode=0o600)


def read_stdin_json():
    try:
        data = json.loads(sys.stdin.read() or "{}")
    except ValueError:
        raise TaskError("Standard input is not valid JSON")
    if not isinstance(data, dict):
        raise TaskError("Standard input must be a JSON object")
    return data


def clean_text(value, what, limit=1024, required=False):
    """A configuration value that is passed to rclone or rsync: one line, no control characters."""
    value = "" if value is None else str(value)
    if re.search(r"[\x00-\x1f\x7f]", value) or len(value) > limit:
        raise TaskError("Invalid " + what)
    if required and not value.strip():
        raise TaskError("No " + what)
    return value


def check_path(path, what):
    if not isinstance(path, str) or not path.startswith("/") or re.search(r"[\x00-\x1f\x7f]", path):
        raise TaskError("Invalid " + what + ": it must be an absolute path")
    if "/../" in path + "/" or "/./" in path + "/":
        raise TaskError("Invalid " + what + ": use a path without . or .. parts")
    return path


def check_folder(folder):
    folder = (folder or "").strip("/")
    if re.search(r"[\x00-\x1f\x7f]", folder) or len(folder) > 1024:
        raise TaskError("Invalid folder")
    if any(part in (".", "..") for part in folder.split("/")) or "//" in folder:
        raise TaskError("Invalid folder: use a path without empty, . or .. parts")
    return folder


def check_patterns(patterns):
    if not isinstance(patterns, list):
        raise TaskError("Invalid exclude patterns")
    for pattern in patterns:
        if not isinstance(pattern, str) or not pattern.strip() or re.search(r"[\x00-\x1f\x7f]", pattern):
            raise TaskError("Invalid exclude pattern: " + str(pattern))
    return patterns


def validate_task(task, secrets=None):
    """Raise TaskError if anything in a task could be unsafe or cannot work."""
    if not isinstance(task, dict) or not TASK_ID_RE.match(str(task.get("id", ""))):
        raise TaskError("Invalid task id")
    clean_text(task.get("name"), "task name", 200, required=True)
    if task.get("type") not in ("rsync", "cloud"):
        raise TaskError("Unknown task type")
    if task.get("direction") not in ("push", "pull"):
        raise TaskError("Invalid direction")
    check_path(task.get("path"), "local path")
    if task.get("path") == "/":
        raise TaskError("The local path cannot be /")
    check_patterns(task.get("excludes", []))
    bwlimit = task.get("bwlimit", 0)
    if not isinstance(bwlimit, int) or bwlimit < 0:
        raise TaskError("Invalid bandwidth limit")
    if task.get("snapshot") and task.get("direction") != "push":
        raise TaskError("A snapshot can only be taken for a push")

    if task["type"] == "rsync":
        rsync = task.get("rsync")
        if not isinstance(rsync, dict):
            raise TaskError("Missing rsync settings")
        host = str(rsync.get("host", ""))
        if not HOST_RE.match(host) or host.startswith("-"):
            raise TaskError("Invalid remote host")
        port = rsync.get("port", 22)
        if not isinstance(port, int) or not 0 < port < 65536:
            raise TaskError("Invalid port")
        if rsync.get("mode") == "ssh":
            if not USER_RE.match(str(rsync.get("user", ""))):
                raise TaskError("Invalid remote user")
            check_path(rsync.get("remotePath"), "remote path")
        elif rsync.get("mode") == "module":
            if rsync.get("user") and not USER_RE.match(str(rsync.get("user"))):
                raise TaskError("Invalid module user")
            if not MODULE_RE.match(str(rsync.get("module", ""))):
                raise TaskError("Invalid rsync module")
            check_folder(rsync.get("remotePath", ""))
        else:
            raise TaskError("Unknown rsync mode")
        options = rsync.get("options") or {}
        if not isinstance(options, dict) or any(k not in RSYNC_OPTIONS for k in options):
            raise TaskError("Unknown rsync option")
    else:
        cloud = task.get("cloud")
        if not isinstance(cloud, dict):
            raise TaskError("Missing cloud sync settings")
        if cloud.get("mode") not in ("sync", "copy", "move"):
            raise TaskError("Invalid transfer mode")
        if not BUCKET_RE.match(str(cloud.get("bucket", ""))):
            raise TaskError("Invalid bucket")
        check_folder(cloud.get("folder", ""))
        transfers = cloud.get("transfers", 4)
        if not isinstance(transfers, int) or not 1 <= transfers <= 64:
            raise TaskError("Invalid number of transfers")
        if cloud.get("storageClass") and not STORAGE_CLASS_RE.match(str(cloud["storageClass"])):
            raise TaskError("Invalid storage class")
        if secrets is not None and str(cloud.get("credential")) not in secrets["credentials"]:
            raise TaskError("The cloud credential of this task does not exist")

    schedule = calendar_for(task)
    if schedule is not None and ("\n" in schedule or not schedule.strip()):
        raise TaskError("Invalid schedule")


# ---------------------------------------------------------------------------- cloud credentials

def public_credential(credential):
    view = {k: v for k, v in credential.items() if k not in SECRET_FIELDS.get(credential.get("provider"), ())}
    for field in SECRET_FIELDS.get(credential.get("provider"), ()):
        view[field + "Set"] = bool(credential.get(field))
    return view


def validate_credential(credential):
    if not TASK_ID_RE.match(str(credential.get("id", ""))):
        raise TaskError("Invalid credential id")
    clean_text(credential.get("name"), "credential name", 200, required=True)
    provider = credential.get("provider")
    if provider not in PROVIDERS:
        raise TaskError("Unknown provider")
    if provider == "s3":
        if credential.get("s3provider") not in S3_PROVIDERS:
            raise TaskError("Unknown S3 provider")
        clean_text(credential.get("accessKeyId"), "access key ID", 256, required=True)
        clean_text(credential.get("secretAccessKey"), "secret access key", 256, required=True)
        if not REGION_RE.match(str(credential.get("region") or "")):
            raise TaskError("Invalid region")
        endpoint = str(credential.get("endpoint") or "")
        if endpoint and not ENDPOINT_RE.match(endpoint):
            raise TaskError("Invalid endpoint")
        if credential["s3provider"] != "AWS" and not endpoint:
            raise TaskError("An endpoint is needed for " + S3_PROVIDERS[credential["s3provider"]])
    else:
        if not ACCOUNT_RE.match(str(credential.get("account") or "")):
            raise TaskError("Invalid account" if provider == "azureblob" else "Invalid application key ID")
        clean_text(credential.get("key"), "key", 512, required=True)


def merge_credential(data, stored):
    """A credential from the page: a blank secret keeps the one already saved."""
    provider = data.get("provider")
    credential = {"id": data.get("id"), "name": data.get("name"), "provider": provider}
    fields = {"s3": ("s3provider", "accessKeyId", "secretAccessKey", "region", "endpoint"),
              "b2": ("account", "key"), "azureblob": ("account", "key")}.get(provider, ())
    for field in fields:
        value = data.get(field)
        if isinstance(value, str):
            value = value.strip()
        if field in SECRET_FIELDS.get(provider, ()) and not value and stored and stored.get("provider") == provider:
            value = stored.get(field, "")
        credential[field] = value if value is not None else ""
    return credential


def rclone_remote_env(credential, name="ZFSREMOTE"):
    """rclone reads a remote called name.lower() from RCLONE_CONFIG_<NAME>_<OPTION> variables."""
    prefix = "RCLONE_CONFIG_" + name + "_"
    provider = credential["provider"]
    env = {prefix + "TYPE": provider}
    if provider == "s3":
        env[prefix + "PROVIDER"] = credential["s3provider"]
        env[prefix + "ENV_AUTH"] = "false"
        env[prefix + "ACCESS_KEY_ID"] = credential["accessKeyId"]
        env[prefix + "SECRET_ACCESS_KEY"] = credential["secretAccessKey"]
        if credential.get("region"):
            env[prefix + "REGION"] = credential["region"]
        if credential.get("endpoint"):
            env[prefix + "ENDPOINT"] = credential["endpoint"]
        if credential["s3provider"] in ("Minio", "Ceph", "Other"):
            env[prefix + "FORCE_PATH_STYLE"] = "true"
    elif provider == "b2":
        env[prefix + "ACCOUNT"] = credential["account"]
        env[prefix + "KEY"] = credential["key"]
    elif provider == "azureblob":
        env[prefix + "ACCOUNT"] = credential["account"]
        env[prefix + "KEY"] = credential["key"]
    return env


def rclone_binary():
    binary = shutil.which("rclone")
    if not binary:
        raise TaskError("rclone is not installed. Install the rclone package to use cloud sync tasks.")
    return binary


def rclone_base_env():
    env = {k: v for k, v in os.environ.items() if not k.startswith("RCLONE_")}
    env["RCLONE_CONFIG"] = os.devnull  # Only the remotes defined in the environment
    return env


def rclone_obscure(value):
    result = subprocess.run([rclone_binary(), "obscure", "-"], input=value, stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE, text=True, env=rclone_base_env(), timeout=30)
    if result.returncode != 0:
        raise TaskError("rclone obscure: " + (result.stderr.strip() or "failed"))
    return result.stdout.strip()


def rclone_error(stderr):
    """The useful line of rclone's error output."""
    lines = [line for line in (stderr or "").splitlines() if line.strip()]
    for line in reversed(lines):
        try:
            entry = json.loads(line)
            if isinstance(entry, dict) and entry.get("level") in ("error", "critical") and entry.get("msg"):
                return str(entry["msg"]).strip()
        except ValueError:
            pass
    return re.sub(r"^\d{4}/\d\d/\d\d \d\d:\d\d:\d\d (ERROR|CRITICAL|NOTICE) ?:? ?", "", lines[-1]) if lines else "rclone failed"


def cmd_credentials():
    secrets = load_secrets()
    used = {}
    for task in load_config():
        if isinstance(task, dict) and task.get("type") == "cloud":
            credential = str((task.get("cloud") or {}).get("credential"))
            used.setdefault(credential, []).append(str(task.get("name", task.get("id"))))
    result = []
    for credential in secrets["credentials"].values():
        view = public_credential(credential)
        view["usedBy"] = used.get(credential.get("id"), [])
        result.append(view)
    result.sort(key=lambda c: str(c.get("name", "")).lower())
    print(json.dumps({"credentials": result, "s3providers": S3_PROVIDERS}))


def cmd_credential_save():
    data = read_stdin_json()
    secrets = load_secrets()
    stored = secrets["credentials"].get(str(data.get("id")))
    credential = merge_credential(data, stored)
    validate_credential(credential)
    secrets["credentials"][credential["id"]] = credential
    save_secrets(secrets)
    print(json.dumps(public_credential(credential)))


def cmd_credential_delete(credential_id):
    secrets = load_secrets()
    if credential_id not in secrets["credentials"]:
        raise TaskError("Credential not found")
    users = [str(t.get("name", t.get("id"))) for t in load_config()
             if isinstance(t, dict) and t.get("type") == "cloud" and (t.get("cloud") or {}).get("credential") == credential_id]
    if users:
        raise TaskError("The credential is used by: " + ", ".join(users))
    del secrets["credentials"][credential_id]
    save_secrets(secrets)
    print("OK")


def cmd_credential_test():
    data = read_stdin_json()
    secrets = load_secrets()
    if data.get("provider"):
        credential = merge_credential(data, secrets["credentials"].get(str(data.get("id"))))
        if not credential.get("id"):
            credential["id"] = "test"
        if not credential.get("name"):
            credential["name"] = "test"
    else:
        credential = secrets["credentials"].get(str(data.get("id")))
        if not credential:
            raise TaskError("Credential not found")
    validate_credential(credential)
    env = rclone_base_env()
    env.update(rclone_remote_env(credential))
    try:
        result = subprocess.run([rclone_binary(), "lsjson", "--dirs-only", "--max-depth", "1", "--use-json-log",
                                 "--contimeout", "15s", "--timeout", "30s", "--retries", "1", "--low-level-retries", "2",
                                 "zfsremote:"], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=env, timeout=90)
    except subprocess.TimeoutExpired:
        raise TaskError("The provider did not answer in time")
    if result.returncode != 0:
        raise TaskError(rclone_error(result.stderr))
    try:
        buckets = [entry["Name"] for entry in json.loads(result.stdout or "[]") if entry.get("IsDir")]
    except (ValueError, TypeError, KeyError):
        buckets = []
    print(json.dumps({"buckets": sorted(buckets)}))


# ---------------------------------------------------------------------------- task secrets

TASK_SECRET_FIELDS = ("rsyncPassword", "encryptionPassword", "encryptionSalt")


def cmd_task_secret(task_id):
    if not TASK_ID_RE.match(task_id):
        raise TaskError("Invalid task id")
    data = read_stdin_json()
    secrets = load_secrets()
    current = secrets["tasks"].get(task_id, {})
    for field in TASK_SECRET_FIELDS:
        if field in data:
            value = data[field]
            if value is None or value == "":
                current.pop(field, None)
            else:
                current[field] = clean_text(value, "secret", 1024)
    if current:
        secrets["tasks"][task_id] = current
    else:
        secrets["tasks"].pop(task_id, None)
    save_secrets(secrets)
    print("OK")


def cmd_task_secret_status():
    secrets = load_secrets()
    print(json.dumps({task_id: {field: bool(values.get(field)) for field in TASK_SECRET_FIELDS}
                      for task_id, values in secrets["tasks"].items()}))


# ---------------------------------------------------------------------------- rsync

def rsync_binary():
    binary = shutil.which("rsync")
    if not binary:
        raise TaskError("rsync is not installed. Install the rsync package to use rsync tasks.")
    return binary


def ssh_options(port):
    """ssh as rsync runs it: the replication key, with the same safe defaults as replication."""
    return [
        "ssh", "-i", repl.SSH_KEY,
        "-o", "BatchMode=yes",
        "-o", "IdentitiesOnly=yes",
        "-o", "StrictHostKeyChecking=accept-new",
        "-o", "UserKnownHostsFile=" + repl.KNOWN_HOSTS,
        "-o", "ConnectTimeout=20",
        "-o", "ServerAliveInterval=30",
        "-p", str(port),
    ]


def rsync_remote(rsync, with_path=True):
    """The remote side as rsync writes it, and the environment it needs."""
    host = rsync["host"]
    if ":" in host and not host.startswith("["):
        host = "[" + host + "]"  # IPv6
    if rsync["mode"] == "ssh":
        return rsync["user"] + "@" + host + ":" + (rsync["remotePath"] if with_path else "")
    user = (rsync["user"] + "@") if rsync.get("user") else ""
    port = rsync.get("port", 873)
    folder = check_folder(rsync.get("remotePath", "")) if with_path else ""
    return "rsync://" + user + host + (":" + str(port) if port and port != 873 else "") + "/" + \
        (rsync["module"] + ("/" + folder if folder else "") if with_path else "")


def rsync_argv(task, source, destination, dry_run):
    rsync = task["rsync"]
    options = rsync.get("options") or {}
    argv = [rsync_binary(), "--info=progress2,stats2", "--no-inc-recursive", "--human-readable", "--outbuf=L"]
    if options.get("archive", True):
        argv.append("--archive")
    else:
        if options.get("recursive", True):
            argv.append("--recursive")
        if options.get("times", True):
            argv.append("--times")
        if options.get("permissions"):
            argv.append("--perms")
    for key, flag in (("compress", "--compress"), ("delete", "--delete"), ("xattrs", "--xattrs"),
                      ("acls", "--acls"), ("hardlinks", "--hard-links"), ("delayUpdates", "--delay-updates"),
                      ("sparse", "--sparse"), ("numericIds", "--numeric-ids")):
        if options.get(key):
            argv.append(flag)
    if task.get("bwlimit"):
        argv.append("--bwlimit=" + str(task["bwlimit"]))
    for pattern in task.get("excludes", []):
        argv.append("--exclude=" + pattern)
    if dry_run:
        argv.append("--dry-run")
    if rsync["mode"] == "ssh":
        argv += ["--rsh=" + " ".join(shlex.quote(a) for a in ssh_options(rsync.get("port", 22))), "--protect-args"]
        if rsync.get("sudo"):
            argv.append("--rsync-path=sudo -n rsync")
    else:
        argv.append("--contimeout=20")
    argv += ["--timeout=600", "--", source, destination]
    return argv


def cmd_test_rsync():
    data = read_stdin_json()
    task = {"rsync": data}
    mode = data.get("mode")
    host = str(data.get("host", ""))
    port = data.get("port")
    if not HOST_RE.match(host) or host.startswith("-") or not isinstance(port, int) or not 0 < port < 65536:
        raise TaskError("Invalid host or port")
    if mode == "ssh":
        if not USER_RE.match(str(data.get("user", ""))):
            raise TaskError("Invalid user")
        if not os.path.exists(repl.SSH_KEY):
            raise TaskError("No SSH key yet: create one first")
        argv = ["rsync", "--version"]
        if data.get("sudo"):
            argv = ["sudo", "-n"] + argv
        path = str(data.get("remotePath") or "")
        if path:
            check_path(path, "remote path")
            argv = ["sh", "-c", 'test -d "$1" || { echo "The remote path $1 does not exist" >&2; exit 3; }; ' +
                    " ".join(shlex.quote(a) for a in argv), "check", path]
        result = subprocess.run(ssh_options(port) + ["-l", data["user"], host, "--", repl.remote_command(argv)],
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=60)
        if result.returncode != 0:
            detail = result.stderr.strip()
            if result.returncode == 127 or "not found" in detail:
                detail = "rsync is not installed on the remote system (" + detail + ")"
            raise TaskError(detail or "ssh exited with status " + str(result.returncode))
        version = result.stdout.splitlines()[0] if result.stdout else "rsync"
        print(json.dumps({"message": "Connected. Remote " + version.split("  ")[0].strip()}))
    elif mode == "module":
        if data.get("user") and not USER_RE.match(str(data["user"])):
            raise TaskError("Invalid user")
        env = dict(os.environ)
        password = data.get("password") or ""
        task_id = str(data.get("id") or "")
        if not password and TASK_ID_RE.match(task_id):
            password = load_secrets()["tasks"].get(task_id, {}).get("rsyncPassword", "")
        if password:
            env["RSYNC_PASSWORD"] = clean_text(password, "password")
        module = str(data.get("module") or "")
        if module and not MODULE_RE.match(module):
            raise TaskError("Invalid rsync module")
        task["rsync"] = dict(data, remotePath="")
        target = rsync_remote(task["rsync"], with_path=False) + (module + "/" if module else "")
        result = subprocess.run([rsync_binary(), "--contimeout=15", "--timeout=30", "--list-only", target],
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=env, timeout=60,
                                stdin=subprocess.DEVNULL)
        if result.returncode != 0:
            raise TaskError(result.stderr.strip().splitlines()[0] if result.stderr.strip() else "rsync exited with status " + str(result.returncode))
        if module:
            print(json.dumps({"message": "Connected to module " + module + "."}))
        else:
            modules = [line.split()[0] for line in result.stdout.splitlines() if line.strip() and not line.startswith(" ")]
            print(json.dumps({"message": "Connected. Modules: " + (", ".join(modules) if modules else "none listed"), "modules": modules}))
    else:
        raise TaskError("Unknown rsync mode")


# ---------------------------------------------------------------------------- running a task

class Runner:
    def __init__(self, task, dry_run=False):
        self.task = task
        self.task_id = task["id"]
        self.dry_run = dry_run
        self.state_path = os.path.join(STATE_DIR, self.task_id + ".json")
        self.log_path = os.path.join(STATE_DIR, self.task_id + ".log")
        self.state = read_json(self.state_path, {})
        self.log_file = None
        self.log_size = 0
        self.child = None
        self.snapshot = None
        self.last_progress_write = 0
        self.aborted = False

    # --- state and log

    def log(self, message):
        line = time.strftime("%Y-%m-%d %H:%M:%S") + "  " + message
        print(line, flush=True)
        if self.log_file and self.log_size < LOG_LIMIT:
            self.log_file.write(line + "\n")
            self.log_file.flush()
            self.log_size += len(line) + 1
            if self.log_size >= LOG_LIMIT:
                self.log_file.write("(The log is too long: the rest is left out.)\n")

    def save_state(self, **changes):
        self.state.update(changes)
        write_json(self.state_path, self.state)

    def progress(self, done, total, detail="", force=False):
        now = time.monotonic()
        if force or now - self.last_progress_write >= 2:
            self.last_progress_write = now
            self.save_state(progress={"bytes": done, "total": total, "detail": detail}, bytes=done)

    # --- main

    def run(self):
        os.makedirs(STATE_DIR, exist_ok=True)
        os.makedirs(LOCK_DIR, exist_ok=True)
        lock = open(os.path.join(LOCK_DIR, "backup-" + self.task_id + ".lock"), "w")
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            print("Task is already running", file=sys.stderr)
            return 1

        signal.signal(signal.SIGTERM, self.on_signal)
        signal.signal(signal.SIGINT, self.on_signal)

        self.log_file = open(self.log_path, "w")
        started = now_iso()
        self.save_state(state="RUNNING", started=started, finished=None, message="", progress=None, bytes=0,
                        dryRun=self.dry_run)
        kind = "Rsync" if self.task.get("type") == "rsync" else "Cloud sync"
        self.log(kind + " task \"" + str(self.task.get("name", self.task_id)) + "\" started" + (" (dry run: nothing is changed)" if self.dry_run else ""))

        status, message = "SUCCESS", ""
        try:
            secrets = load_secrets()
            validate_task(self.task, secrets)
            source = self.prepare_source()
            if self.task["type"] == "rsync":
                message = self.run_rsync(source, secrets)
            else:
                message = self.run_rclone(source, secrets)
        except Aborted:
            status, message = "ABORTED", "Stopped before it finished"
        except TaskError as error:
            status, message = "FAILED", str(error)
        except Exception as error:  # Report anything unexpected instead of leaving the task "RUNNING"
            status, message = "FAILED", type(error).__name__ + ": " + str(error)
        finally:
            if self.aborted:
                status, message = "ABORTED", "Stopped before it finished"
            if self.child and self.child.poll() is None:
                self.child.kill()
            self.release_snapshot()

        if self.dry_run:
            message = "Dry run: " + message
        self.log(("Finished: " if status == "SUCCESS" else status.capitalize() + ": ") + message)
        finished = now_iso()
        history = self.state.get("history") or []
        history.insert(0, {"state": status, "started": started, "finished": finished, "message": message,
                           "bytes": self.state.get("bytes", 0), "dryRun": self.dry_run})
        self.save_state(state=status, finished=finished, message=message, progress=None, history=history[:HISTORY_LENGTH])
        self.log_file.close()
        if not self.dry_run:
            notify_alerts(self.task_id)
        return 0 if status == "SUCCESS" else 1

    def on_signal(self, signum, frame):
        self.aborted = True
        if self.child and self.child.poll() is None:
            self.child.terminate()

    def check_aborted(self):
        if self.aborted:
            raise Aborted()

    # --- source snapshot

    def prepare_source(self):
        """The local directory to read from or write to. With "snapshot", a read-only snapshot of it."""
        path = self.task["path"].rstrip("/") or "/"
        if self.task["direction"] == "pull":
            if not os.path.isdir(path):
                raise TaskError("The local path " + path + " does not exist")
            return path
        if not os.path.isdir(path):
            raise TaskError("The local path " + path + " does not exist")
        if not self.task.get("snapshot"):
            return path

        datasets = self.zfs(["list", "-H", "-o", "name,mountpoint,mounted", "-t", "filesystem"]).splitlines()
        mounts = []
        for line in datasets:
            parts = line.split("\t")
            if len(parts) == 3 and parts[2] == "yes" and parts[1].startswith("/"):
                mounts.append((parts[0], parts[1].rstrip("/") or "/"))
        owner = None
        for name, mountpoint in mounts:
            if path == mountpoint or path.startswith(mountpoint.rstrip("/") + "/"):
                if owner is None or len(mountpoint) > len(owner[1]):
                    owner = (name, mountpoint)
        if owner is None:
            raise TaskError("Take snapshot is on, but " + path + " is not on a mounted ZFS file system")
        children = [name for name, mountpoint in mounts if mountpoint.startswith(path.rstrip("/") + "/")]
        if children:
            raise TaskError("Take snapshot is on, but " + path + " has other file systems mounted inside it (" +
                            ", ".join(children[:5]) + "). A snapshot of one file system does not include them: pick a "
                            "path without child file systems, or turn Take snapshot off.")

        snapshot = SNAPSHOT_PREFIX + "-" + self.task_id + "-" + time.strftime("%Y-%m-%d_%H-%M-%S")
        self.zfs(["snapshot", owner[0] + "@" + snapshot])
        self.snapshot = owner[0] + "@" + snapshot
        self.log("Took snapshot " + self.snapshot)
        relative = os.path.relpath(path, owner[1])
        snapshot_path = os.path.join(owner[1], ".zfs", "snapshot", snapshot)
        source = snapshot_path if relative == "." else os.path.join(snapshot_path, relative)
        # Reading the directory mounts the snapshot
        if not os.path.isdir(source):
            raise TaskError("The snapshot could not be read at " + source + " (is snapdir disabled on " + owner[0] + "?)")
        return source

    def release_snapshot(self):
        if self.snapshot:
            try:
                self.zfs(["destroy", self.snapshot])
                self.log("Destroyed snapshot " + self.snapshot)
            except TaskError as error:
                self.log("The snapshot " + self.snapshot + " could not be destroyed: " + str(error))
            self.snapshot = None

    def zfs(self, args):
        binary = shutil.which("zfs") or "/sbin/zfs"
        result = subprocess.run([binary] + args, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        if result.returncode != 0:
            raise TaskError("zfs " + " ".join(args[:1]) + ": " + (result.stderr.strip() or "exit status " + str(result.returncode)))
        return result.stdout

    # --- child process output

    def stream(self, argv, env, on_line, on_progress_line=None):
        """Run a command, calling on_line for each line it writes. rsync redraws its progress line with \\r."""
        self.check_aborted()
        self.child = subprocess.Popen(argv, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, env=env,
                                      stdin=subprocess.DEVNULL)
        buffer = b""
        while True:
            ready, _, _ = select.select([self.child.stdout], [], [], 1.0)
            if self.aborted:
                self.child.terminate()
            if not ready:
                if self.child.poll() is not None:
                    break
                continue
            chunk = os.read(self.child.stdout.fileno(), 65536)
            if not chunk:
                break
            buffer += chunk
            while True:
                match = re.search(rb"[\r\n]", buffer)
                if not match:
                    break
                line, terminator, buffer = buffer[:match.start()], buffer[match.start():match.end()], buffer[match.end():]
                text = line.decode("utf-8", "replace").rstrip()
                if not text:
                    continue
                if terminator == b"\r" and on_progress_line:
                    on_progress_line(text)
                elif on_progress_line and on_progress_line(text, final=True):
                    continue
                else:
                    on_line(text)
        if buffer.strip():
            on_line(buffer.decode("utf-8", "replace").rstrip())
        code = self.child.wait()
        self.child = None
        self.check_aborted()
        return code

    # --- rsync

    def run_rsync(self, local, secrets):
        task = self.task
        rsync = task["rsync"]
        env = dict(os.environ)
        if rsync["mode"] == "ssh":
            if not os.path.exists(repl.SSH_KEY):
                raise TaskError("No SSH key yet: open SSH Key on the Replication tab and add the key to the remote system")
        else:
            password = secrets["tasks"].get(self.task_id, {}).get("rsyncPassword")
            if password:
                env["RSYNC_PASSWORD"] = password
            else:
                env.pop("RSYNC_PASSWORD", None)
        remote = rsync_remote(rsync)
        if task["direction"] == "push":
            source, destination = local.rstrip("/") + "/", remote.rstrip("/") + "/"
            self.log("Copying " + task["path"] + " to " + remote)
        else:
            source, destination = remote.rstrip("/") + "/", local.rstrip("/") + "/"
            self.log("Copying " + remote + " to " + task["path"])
        argv = rsync_argv(task, source, destination, self.dry_run)
        self.log("Command: " + " ".join(shlex.quote(a) for a in argv))

        stats = {}
        progress_re = re.compile(r"^\s*([\d.,]+[KMGTP]?)\s+(\d+)%\s+(\S+)\s+(\S+)(?:\s+\((.*)\))?")

        def on_progress(text, final=False):
            match = progress_re.match(text)
            if not match:
                return False
            done = parse_size(match.group(1))
            percent = int(match.group(2))
            total = int(done * 100 / percent) if percent else 0
            self.progress(done, total, match.group(3) + (", " + match.group(5) if match.group(5) else ""))
            return True

        def on_line(text):
            for key, pattern in (("files", r"^Number of regular files transferred: ([\d,]+)"),
                                 ("size", r"^Total transferred file size: ([\d.,]+[KMGTP]?)"),
                                 ("deleted", r"^Number of deleted files: ([\d,]+)")):
                match = re.match(pattern, text)
                if match:
                    stats[key] = match.group(1)
            daemon_error = re.search(r"@ERROR:?\s*(.+)", text)  # may follow a "Password: " prompt on the same line
            if daemon_error:
                stats["error"] = daemon_error.group(1)
            self.log(text)

        code = self.stream(argv, env, on_line, on_progress)
        if code not in (0, 24):  # 24: some files vanished while copying, which is normal for a live file system
            if stats.get("error"):
                raise TaskError("rsync daemon: " + stats["error"])
            raise TaskError(RSYNC_EXIT.get(code, "rsync exited with status " + str(code)) + " (see the log)")
        if "size" in stats:
            self.save_state(bytes=parse_size(stats["size"]))
        message = (stats.get("files", "0") + " files copied (" + stats.get("size", "0") + "B)") if stats else "Finished"
        if stats.get("deleted") and stats["deleted"] != "0":
            message += ", " + stats["deleted"] + " deleted"
        if code == 24:
            message += ". Some files vanished while they were copied"
        return message

    # --- rclone

    def run_rclone(self, local, secrets):
        task = self.task
        cloud = task["cloud"]
        credential = secrets["credentials"][cloud["credential"]]
        task_secrets = secrets["tasks"].get(self.task_id, {})
        env = rclone_base_env()
        env.update(rclone_remote_env(credential))
        folder = check_folder(cloud.get("folder", ""))
        remote_path = cloud["bucket"] + ("/" + folder if folder else "")
        remote = "zfsremote:" + remote_path
        shown = remote_path
        if cloud.get("encryption"):
            password = task_secrets.get("encryptionPassword")
            if not password:
                raise TaskError("Encryption is on, but no encryption password is set")
            env["RCLONE_CONFIG_ZFSCRYPT_TYPE"] = "crypt"
            env["RCLONE_CONFIG_ZFSCRYPT_REMOTE"] = remote
            env["RCLONE_CONFIG_ZFSCRYPT_PASSWORD"] = rclone_obscure(password)
            if task_secrets.get("encryptionSalt"):
                env["RCLONE_CONFIG_ZFSCRYPT_PASSWORD2"] = rclone_obscure(task_secrets["encryptionSalt"])
            env["RCLONE_CONFIG_ZFSCRYPT_FILENAME_ENCRYPTION"] = "standard" if cloud.get("filenameEncryption", True) else "off"
            env["RCLONE_CONFIG_ZFSCRYPT_DIRECTORY_NAME_ENCRYPTION"] = "true" if cloud.get("filenameEncryption", True) else "false"
            remote = "zfscrypt:"
            shown += " (encrypted)"

        if task["direction"] == "push":
            source, destination = local, remote
            self.log(cloud["mode"].capitalize() + " " + task["path"] + " to " + credential.get("name", "") + ": " + shown)
        else:
            source, destination = remote, local
            self.log(cloud["mode"].capitalize() + " " + credential.get("name", "") + ": " + shown + " to " + task["path"])

        argv = [rclone_binary(), cloud["mode"], source, destination, "--use-json-log", "--stats", "2s",
                "--stats-log-level", "NOTICE", "--log-level", "NOTICE", "--transfers", str(cloud.get("transfers", 4)),
                "--checkers", str(max(8, cloud.get("transfers", 4) * 2))]
        if task.get("bwlimit"):
            argv += ["--bwlimit", str(task["bwlimit"]) + "K"]
        for pattern in task.get("excludes", []):
            argv += ["--exclude", pattern]
        if cloud.get("fastList"):
            argv.append("--fast-list")
        if cloud.get("storageClass") and credential["provider"] == "s3":
            argv += ["--s3-storage-class", cloud["storageClass"]]
        if cloud.get("createEmptyDirs", True):
            argv.append("--create-empty-src-dirs")
        if self.dry_run:
            argv.append("--dry-run")
        self.log("Command: " + " ".join(shlex.quote(a) for a in argv))

        result = {"stats": None, "errors": []}

        def on_line(text):
            try:
                entry = json.loads(text)
            except ValueError:
                self.log(text)
                return
            if not isinstance(entry, dict):
                self.log(text)
                return
            stats = entry.get("stats")
            if isinstance(stats, dict):
                result["stats"] = stats
                done = int(stats.get("bytes") or 0)
                total = int(stats.get("totalBytes") or 0)
                speed = stats.get("speed") or 0
                self.progress(done, total, format_bytes(speed) + "/s, " + str(stats.get("transfers", 0)) + " files")
                return
            message = str(entry.get("msg", "")).strip()
            level = entry.get("level", "")
            if level in ("error", "critical"):
                result["errors"].append((entry.get("object") + ": " if entry.get("object") else "") + message)
            if message:
                self.log((level.upper() + ": " if level in ("error", "critical", "warning") else "") +
                         ((entry["object"] + ": ") if entry.get("object") else "") + message)

        code = self.stream(argv, env, on_line)
        stats = result["stats"] or {}
        self.save_state(bytes=int(stats.get("bytes") or 0))
        summary = str(stats.get("transfers", 0)) + " files copied (" + format_bytes(stats.get("bytes") or 0) + ")"
        if stats.get("deletes"):
            summary += ", " + str(stats["deletes"]) + " deleted"
        if code != 0:
            detail = result["errors"][-1] if result["errors"] else "rclone exited with status " + str(code)
            raise TaskError(detail + ". " + summary)
        return summary


RSYNC_EXIT = {
    1: "rsync: syntax or usage error",
    2: "rsync: protocol incompatibility",
    3: "rsync: errors selecting input or output files or directories",
    5: "rsync: error starting the client-server protocol",
    10: "rsync: error in socket I/O (could not connect)",
    11: "rsync: error in file I/O",
    12: "rsync: error in the data stream",
    20: "rsync: stopped by a signal",
    23: "rsync: some files could not be transferred",
    30: "rsync: timeout while sending or receiving data",
    35: "rsync: timeout waiting for the daemon connection",
    255: "ssh: the connection failed",
}


def parse_size(text):
    text = text.replace(",", "")
    match = re.match(r"^([\d.]+)([KMGTP]?)", text)
    if not match:
        return 0
    return int(float(match.group(1)) * (1024 ** " KMGTP".index(match.group(2) or " ")))


def notify_alerts(task_id):
    """Let the email alerts decide whether to mail about this run. Never fails the run."""
    alerts = os.path.join(os.path.dirname(os.path.dirname(os.path.realpath(__file__))), "alerts", "zfs-alerts.py")
    if not os.path.exists(alerts):
        return
    try:
        subprocess.run([sys.executable, alerts, "backup", task_id], stdout=subprocess.DEVNULL,
                       stderr=subprocess.DEVNULL, timeout=120)
    except (OSError, subprocess.SubprocessError):
        pass


# ---------------------------------------------------------------------------- systemd units

def script_path():
    return os.path.realpath(__file__)


def service_unit():
    return "\n".join([
        "# Generated by Cockpit ZFS Manager. Do not edit: changes are overwritten.",
        "[Unit]",
        "Description=ZFS backup task %i",
        "After=zfs.target network-online.target",
        "Wants=network-online.target",
        "",
        "[Service]",
        "Type=oneshot",
        "ExecStart=" + sys.executable + " " + script_path() + " run %i",
        "Nice=10",
        "IOSchedulingClass=best-effort",
        "IOSchedulingPriority=6",
        "",
    ])


def timer_unit(task, calendar):
    name = re.sub(r"[^A-Za-z0-9 ._-]", "", str(task.get("name", task["id"])))
    return "\n".join([
        "# Generated by Cockpit ZFS Manager. Do not edit: changes are overwritten.",
        "[Unit]",
        "Description=Schedule for ZFS backup task " + name,
        "",
        "[Timer]",
        "OnCalendar=" + calendar,
        "Persistent=true",
        "Unit=" + UNIT_PREFIX + "@" + task["id"] + ".service",
        "",
        "[Install]",
        "WantedBy=timers.target",
        "",
    ])


def cmd_sync():
    tasks = load_config()
    secrets = load_secrets()
    for task in tasks:
        validate_task(task, secrets)
        calendar = calendar_for(task)
        if calendar:
            check_calendar(calendar)

    write_if_changed(os.path.join(UNIT_DIR, SERVICE_TEMPLATE), service_unit())

    wanted = {}
    for task in tasks:
        calendar = calendar_for(task)
        if calendar:
            timer = UNIT_PREFIX + "-" + task["id"] + ".timer"
            write_if_changed(os.path.join(UNIT_DIR, timer), timer_unit(task, calendar))
            wanted[timer] = bool(task.get("enabled", True))

    stale = [name for name in os.listdir(UNIT_DIR)
             if name.startswith(UNIT_PREFIX + "-") and name.endswith(".timer") and name not in wanted]
    for name in stale:
        systemctl("disable", "--now", name, check=False)
        os.remove(os.path.join(UNIT_DIR, name))

    systemctl("daemon-reload")
    for timer, enabled in wanted.items():
        if enabled:
            systemctl("enable", "--now", timer)
            systemctl("restart", timer)  # Pick up a changed schedule
        else:
            systemctl("disable", "--now", timer, check=False)

    # Forget the state and secrets of tasks that were deleted
    ids = {task["id"] for task in tasks}
    if os.path.isdir(STATE_DIR):
        for name in os.listdir(STATE_DIR):
            base = name.split(".", 1)[0]
            if base not in ids and (name.endswith(".json") or name.endswith(".log")):
                os.remove(os.path.join(STATE_DIR, name))
    stale_secrets = [task_id for task_id in secrets["tasks"] if task_id not in ids]
    if stale_secrets:
        for task_id in stale_secrets:
            del secrets["tasks"][task_id]
        save_secrets(secrets)
    print("OK")


def lock_held(task_id):
    path = os.path.join(LOCK_DIR, "backup-" + task_id + ".lock")
    if not os.path.exists(path):
        return False
    with open(path, "w") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return True
        fcntl.flock(lock, fcntl.LOCK_UN)
    return False


def unit_active(unit):
    return systemctl("show", unit, "-p", "ActiveState", "--value", check=False).stdout.strip() in ("active", "activating")


def cmd_status():
    tasks = load_config()
    result = {}
    for task in tasks:
        task_id = task.get("id") if isinstance(task, dict) else None
        if not TASK_ID_RE.match(str(task_id)):
            continue
        state = read_json(os.path.join(STATE_DIR, task_id + ".json"), {})
        active = unit_active(UNIT_PREFIX + "@" + task_id + ".service") or unit_active(DRY_RUN_UNIT_PREFIX + task_id + ".service")
        held = lock_held(task_id)
        if state.get("state") == "RUNNING" and not active and not held:
            # The runner was killed without recording a result (for example by a reboot)
            state["state"] = "FAILED"
            state["message"] = state.get("message") or "Stopped unexpectedly"
        next_run = None
        try:
            scheduled = calendar_for(task)
        except TaskError:
            scheduled = None
        if scheduled and task.get("enabled", True):
            timer = UNIT_PREFIX + "-" + task_id + ".timer"
            next_run = usec_to_iso(systemctl("show", timer, "-p", "NextElapseUSecRealtime", "--value", "--timestamp=unix", check=False).stdout.strip().lstrip("@"))
            if next_run is None:
                raw = systemctl("show", timer, "-p", "NextElapseUSecRealtime", "--value", check=False).stdout.strip()
                next_run = raw or None
        result[task_id] = {
            "state": state.get("state", "PENDING"),
            "running": active or (state.get("state") == "RUNNING" and held),
            "dryRun": bool(state.get("dryRun")),
            "started": state.get("started"),
            "finished": state.get("finished"),
            "message": state.get("message", ""),
            "progress": state.get("progress"),
            "bytes": state.get("bytes", 0),
            "history": state.get("history", []),
            "next": next_run,
        }
    print(json.dumps(result))


def cmd_start(task_id, dry_run):
    task = find_task(task_id)
    validate_task(task, load_secrets())
    if lock_held(task_id):
        raise TaskError("Task is already running")
    if dry_run:
        # A transient unit: the template service cannot take extra arguments
        subprocess.run(["systemctl", "reset-failed", DRY_RUN_UNIT_PREFIX + task_id + ".service"],
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        result = subprocess.run(["systemd-run", "--unit", DRY_RUN_UNIT_PREFIX + task_id, "--no-block", "--quiet",
                                 "--description", "ZFS backup task " + task_id + " (dry run)", "--property", "Nice=10",
                                 sys.executable, script_path(), "run", task_id, "--dry-run"],
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        if result.returncode != 0:
            raise TaskError("systemd-run: " + result.stdout.strip())
    else:
        if not os.path.exists(os.path.join(UNIT_DIR, SERVICE_TEMPLATE)):
            cmd_sync()
        systemctl("start", "--no-block", UNIT_PREFIX + "@" + task_id + ".service")
    print("OK")


def main(argv):
    if len(argv) < 2:
        print("usage: zfs-backup.py COMMAND", file=sys.stderr)
        return 2
    command, args = argv[1], argv[2:]
    try:
        if command == "run" and len(args) in (1, 2) and (len(args) == 1 or args[1] == "--dry-run"):
            return Runner(find_task(args[0]), dry_run=len(args) == 2).run()
        if command == "start" and len(args) in (1, 2) and (len(args) == 1 or args[1] == "--dry-run"):
            cmd_start(args[0], len(args) == 2)
            return 0
        if command == "stop" and len(args) == 1:
            find_task(args[0])
            systemctl("stop", "--no-block", UNIT_PREFIX + "@" + args[0] + ".service", check=False)
            systemctl("stop", "--no-block", DRY_RUN_UNIT_PREFIX + args[0] + ".service", check=False)
            print("OK")
            return 0
        if command == "sync" and not args:
            cmd_sync()
            return 0
        if command == "status" and not args:
            cmd_status()
            return 0
        if command == "log" and len(args) == 1:
            find_task(args[0])
            try:
                with open(os.path.join(STATE_DIR, args[0] + ".log")) as f:
                    sys.stdout.write(f.read())
            except OSError:
                print("This task has not run yet.")
            return 0
        if command == "credentials" and not args:
            cmd_credentials()
            return 0
        if command == "credential-save" and not args:
            cmd_credential_save()
            return 0
        if command == "credential-delete" and len(args) == 1:
            cmd_credential_delete(args[0])
            return 0
        if command == "credential-test" and not args:
            cmd_credential_test()
            return 0
        if command == "task-secret" and len(args) == 1:
            cmd_task_secret(args[0])
            return 0
        if command == "task-secret-status" and not args:
            cmd_task_secret_status()
            return 0
        if command == "test-rsync" and not args:
            cmd_test_rsync()
            return 0
        if command == "check-calendar" and len(args) == 1:
            print(check_calendar(args[0]))
            return 0
    except TaskError as error:
        print(str(error), file=sys.stderr)
        return 1
    except subprocess.TimeoutExpired:
        print("Timed out", file=sys.stderr)
        return 1
    print("Unknown command or wrong arguments: " + " ".join(argv[1:]), file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv))
