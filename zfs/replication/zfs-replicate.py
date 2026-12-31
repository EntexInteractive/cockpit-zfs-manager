#!/usr/bin/env python3
#
# This file is part of Cockpit ZFS Manager.
#
# Cockpit ZFS Manager is free software; you can redistribute it and/or modify it
# under the terms of the GNU Lesser General Public License as published by the
# Free Software Foundation; either version 3 of the License, or (at your option)
# any later version.
#
# Replication task runner. Uses only the Python standard library, zfs, ssh and systemd.
#
# Tasks live in /etc/cockpit/zfs/replication.json and are edited by the Replication page.
# Each scheduled task gets a systemd timer that starts cockpit-zfs-replication@<id>.service,
# which runs "zfs-replicate.py run <id>":
#
#   1. take a snapshot named <prefix>-YYYY-MM-DD_HH-MM-SS of every source (recursively if asked)
#   2. for each dataset, find the newest snapshot both sides share (matched by GUID) and send
#      everything after it with "zfs send -I", or the whole dataset if the destination is new
#   3. prune the task's own snapshots on both sides down to the configured retention
#
# Commands (all print JSON or plain text for the page and exit non-zero on failure):
#   run <id>            run a task in the foreground (what the systemd service does)
#   start <id>          start a task in the background through systemd
#   stop <id>           stop a running task
#   sync                write and (re)enable the systemd units for the current configuration
#   status              print the state, last run and next run of every task as JSON
#   log <id>            print the log of the task's last run
#   keygen              create the replication SSH key if needed and print its public key
#   test-ssh <host> <port> <user> <sudo:0|1>   check an SSH connection and print the remote pools
#   check-calendar <expr>   validate a systemd OnCalendar expression

import datetime
import fcntl
import json
import os
import re
import select
import shlex
import shutil
import signal
import socket
import subprocess
import sys
import time

CONFIG_PATH = "/etc/cockpit/zfs/replication.json"
SSH_DIR = "/etc/cockpit/zfs/replication"
SSH_KEY = SSH_DIR + "/id_ed25519"
KNOWN_HOSTS = SSH_DIR + "/known_hosts"
STATE_DIR = "/var/lib/cockpit-zfs-manager/replication"
LOCK_DIR = "/run/cockpit-zfs-manager"
UNIT_DIR = "/etc/systemd/system"
UNIT_PREFIX = "cockpit-zfs-replication"
SERVICE_TEMPLATE = UNIT_PREFIX + "@.service"
SNAPSHOT_TIME_FORMAT = "%Y-%m-%d_%H-%M-%S"
SNAPSHOT_TIME_RE = r"\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}"
HISTORY_LENGTH = 20
CHUNK = 1024 * 1024

TASK_ID_RE = re.compile(r"^[a-z0-9]{1,32}$")
DATASET_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.:/ -]*$")
PREFIX_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$")
HOST_RE = re.compile(r"^[A-Za-z0-9._:\[\]-]+$")
USER_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9._-]*$")

SCHEDULE_PRESETS = {
    "hourly": "hourly",
    "daily": "*-*-* 00:00:00",
    "weekly": "Sun *-*-* 00:00:00",
    "monthly": "*-*-01 00:00:00",
}


class TaskError(Exception):
    pass


class Aborted(Exception):
    pass


# ---------------------------------------------------------------------------- helpers

def now_iso():
    return datetime.datetime.now().astimezone().isoformat(timespec="seconds")


def write_json(path, data):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w") as f:
        json.dump(data, f, indent=2)
        f.write("\n")
    os.replace(tmp, path)


def read_json(path, default):
    try:
        with open(path) as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def load_config():
    config = read_json(CONFIG_PATH, {})
    tasks = config.get("tasks") if isinstance(config, dict) else None
    return tasks if isinstance(tasks, list) else []


def find_task(task_id):
    if not TASK_ID_RE.match(task_id or ""):
        raise TaskError("Invalid task id: " + str(task_id))
    for task in load_config():
        if task.get("id") == task_id:
            return task
    raise TaskError("Replication task not found: " + task_id)


def validate_task(task):
    """Raise TaskError if anything in a task could be unsafe or cannot work."""
    if not TASK_ID_RE.match(str(task.get("id", ""))):
        raise TaskError("Invalid task id")
    sources = task.get("sources")
    if not isinstance(sources, list) or not sources:
        raise TaskError("No source datasets")
    for source in sources:
        if not isinstance(source, str) or not DATASET_RE.match(source) or "@" in source:
            raise TaskError("Invalid source dataset: " + str(source))
    target = task.get("target", "")
    if not isinstance(target, str) or not DATASET_RE.match(target) or "@" in target:
        raise TaskError("Invalid destination dataset: " + str(target))
    if len(sources) == 1 and "/" not in target:
        raise TaskError("The destination must be a dataset inside a pool, such as " + target + "/" + sources[0].rsplit("/", 1)[-1])
    if not PREFIX_RE.match(str(task.get("prefix", ""))):
        raise TaskError("Invalid snapshot prefix")
    if task.get("transport") == "ssh":
        ssh = task.get("ssh") or {}
        if not HOST_RE.match(str(ssh.get("host", ""))) or str(ssh.get("host", "")).startswith("-"):
            raise TaskError("Invalid SSH host")
        if not USER_RE.match(str(ssh.get("user", ""))):
            raise TaskError("Invalid SSH user")
        port = ssh.get("port", 22)
        if not isinstance(port, int) or not 0 < port < 65536:
            raise TaskError("Invalid SSH port")
    elif task.get("transport") != "local":
        raise TaskError("Unknown transport")
    for side in ("source", "target"):
        keep = (task.get("retention") or {}).get(side, 0)
        if not isinstance(keep, int) or keep < 0:
            raise TaskError("Invalid retention")
    schedule = calendar_for(task)
    if schedule is not None and ("\n" in schedule or not schedule.strip()):
        raise TaskError("Invalid schedule")


def calendar_for(task):
    """Return the OnCalendar value of a task, or None when it only runs manually."""
    schedule = task.get("schedule") or {}
    preset = schedule.get("preset", "manual")
    if preset == "manual":
        return None
    if preset == "custom":
        return str(schedule.get("calendar", "")).strip()
    if preset in SCHEDULE_PRESETS:
        return SCHEDULE_PRESETS[preset]
    raise TaskError("Unknown schedule: " + str(preset))


def systemctl(*args, check=True):
    result = subprocess.run(["systemctl"] + list(args), stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    if check and result.returncode != 0:
        raise TaskError("systemctl " + " ".join(args) + ": " + result.stdout.strip())
    return result


# ---------------------------------------------------------------------------- zfs on either side

class Side:
    """Runs zfs commands on the local machine or, over SSH, on the destination."""

    def __init__(self, task, remote):
        self.remote = remote
        self.task = task
        ssh = task.get("ssh") or {}
        self.sudo = bool(ssh.get("sudo")) and remote

    def ssh_command(self):
        ssh = self.task.get("ssh") or {}
        return ssh_base(ssh.get("host"), ssh.get("port", 22), ssh.get("user"))

    def wrap(self, argv):
        if not self.remote:
            return argv
        if self.sudo:
            argv = ["sudo", "-n"] + argv
        return self.ssh_command() + ["--", remote_command(argv)]

    def run(self, argv, check=True):
        result = subprocess.run(self.wrap(argv), stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        if check and result.returncode != 0:
            raise TaskError((" ".join(argv)) + ": " + (result.stderr.strip() or "exit status " + str(result.returncode)))
        return result

    def exists(self, dataset):
        result = self.run(["zfs", "list", "-H", "-o", "name", dataset], check=False)
        if result.returncode == 0:
            return True
        if "does not exist" in result.stderr:
            return False
        raise TaskError("zfs list " + dataset + ": " + result.stderr.strip())

    def datasets(self, root, recursive):
        argv = ["zfs", "list", "-H", "-o", "name", "-t", "filesystem,volume"]
        argv += ["-r", root] if recursive else [root]
        return [line for line in self.run(argv).stdout.splitlines() if line]

    def snapshots(self, dataset):
        """Snapshots of one dataset, oldest first, as a list of (name after @, guid)."""
        result = self.run(["zfs", "list", "-H", "-p", "-o", "name,guid", "-t", "snapshot", "-s", "createtxg", "-d", "1", dataset])
        snapshots = []
        for line in result.stdout.splitlines():
            parts = line.split("\t")
            if len(parts) == 2 and "@" in parts[0]:
                snapshots.append((parts[0].split("@", 1)[1], parts[1]))
        return snapshots

    def destroy_snapshots(self, dataset, names):
        # Destroy in batches to keep each command line short
        for i in range(0, len(names), 50):
            self.run(["zfs", "destroy", dataset + "@" + ",".join(names[i:i + 50])])


def remote_command(argv):
    # The remote login shell parses the command, so quote every argument. zfs is often in an sbin
    # directory that is not on a non-root user's PATH.
    return "PATH=$PATH:/usr/local/sbin:/usr/sbin:/sbin; export PATH; " + " ".join(shlex.quote(a) for a in argv)


def ssh_base(host, port, user):
    return [
        "ssh", "-i", SSH_KEY,
        "-o", "BatchMode=yes",
        "-o", "IdentitiesOnly=yes",
        "-o", "StrictHostKeyChecking=accept-new",
        "-o", "UserKnownHostsFile=" + KNOWN_HOSTS,
        "-o", "ConnectTimeout=20",
        "-o", "ServerAliveInterval=30",
        "-p", str(port),
        "-l", user,
        host,
    ]


# ---------------------------------------------------------------------------- running a task

class Runner:
    def __init__(self, task):
        self.task = task
        self.task_id = task["id"]
        self.state_path = os.path.join(STATE_DIR, self.task_id + ".json")
        self.log_path = os.path.join(STATE_DIR, self.task_id + ".log")
        self.state = read_json(self.state_path, {})
        self.log_file = None
        self.children = []
        self.last_progress_write = 0
        self.aborted = False
        self.source = Side(task, remote=False)
        self.target = Side(task, remote=task.get("transport") == "ssh")
        prefix = re.escape(task["prefix"])
        self.owned_re = re.compile("^" + prefix + "-" + SNAPSHOT_TIME_RE + "$")

    # --- state and log

    def log(self, message):
        line = time.strftime("%Y-%m-%d %H:%M:%S") + "  " + message
        print(line, flush=True)
        if self.log_file:
            self.log_file.write(line + "\n")
            self.log_file.flush()

    def save_state(self, **changes):
        self.state.update(changes)
        write_json(self.state_path, self.state)

    def progress(self, done, total, dataset, force=False):
        now = time.monotonic()
        if force or now - self.last_progress_write >= 2:
            self.last_progress_write = now
            self.save_state(progress={"dataset": dataset, "bytes": done, "total": total})

    # --- main

    def run(self):
        os.makedirs(STATE_DIR, exist_ok=True)
        os.makedirs(LOCK_DIR, exist_ok=True)
        lock = open(os.path.join(LOCK_DIR, "replication-" + self.task_id + ".lock"), "w")
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            print("Task is already running", file=sys.stderr)
            return 1

        signal.signal(signal.SIGTERM, self.on_signal)
        signal.signal(signal.SIGINT, self.on_signal)

        self.log_file = open(self.log_path, "w")
        started = now_iso()
        self.save_state(state="RUNNING", started=started, finished=None, message="", progress=None, bytes=0)
        self.log("Replication task \"" + str(self.task.get("name", self.task_id)) + "\" started")

        status, message = "SUCCESS", ""
        try:
            validate_task(self.task)
            message = self.replicate()
        except Aborted:
            status, message = "ABORTED", "Stopped before it finished"
        except TaskError as error:
            status, message = "FAILED", str(error)
        except Exception as error:  # Report anything unexpected instead of leaving the task "RUNNING"
            status, message = "FAILED", type(error).__name__ + ": " + str(error)
        finally:
            if self.aborted:
                status, message = "ABORTED", "Stopped before it finished"
            for child in self.children:
                if child.poll() is None:
                    child.kill()

        self.log(("Finished: " if status == "SUCCESS" else status.capitalize() + ": ") + message)
        finished = now_iso()
        history = self.state.get("history") or []
        history.insert(0, {"state": status, "started": started, "finished": finished, "message": message, "bytes": self.state.get("bytes", 0)})
        self.save_state(state=status, finished=finished, message=message, progress=None, history=history[:HISTORY_LENGTH])
        self.log_file.close()
        notify_alerts(self.task_id)
        return 0 if status == "SUCCESS" else 1

    def on_signal(self, signum, frame):
        self.aborted = True
        for child in self.children:
            if child.poll() is None:
                child.terminate()

    def check_aborted(self):
        if self.aborted:
            raise Aborted()

    def replicate(self):
        task = self.task
        recursive = bool(task.get("recursive"))
        sources = task["sources"]
        snapshot = task["prefix"] + "-" + time.strftime(SNAPSHOT_TIME_FORMAT)

        if self.target.remote:
            self.log("Destination: " + task["ssh"]["user"] + "@" + task["ssh"]["host"] + ":" + task["target"])
        else:
            self.log("Destination: " + task["target"])

        # One source is received as the destination itself, several are received inside it.
        # Create the dataset they are received into if it is missing.
        parent = task["target"].rsplit("/", 1)[0] if len(sources) == 1 else task["target"]
        if not self.target.exists(parent):
            if "/" not in parent:
                raise TaskError("Destination pool " + parent + " does not exist")
            self.log("Creating " + parent + " on the destination")
            self.target.run(["zfs", "create", "-p", "-o", "canmount=off", parent])

        for source in sources:
            self.check_aborted()
            argv = ["zfs", "snapshot"] + (["-r"] if recursive else []) + [source + "@" + snapshot]
            self.log("Creating snapshot " + source + "@" + snapshot + (" (recursive)" if recursive else ""))
            self.source.run(argv)

        sent, total_bytes = 0, 0
        for source in sources:
            target_root = task["target"] if len(sources) == 1 else task["target"] + "/" + source.rsplit("/", 1)[-1]
            for dataset in self.source.datasets(source, recursive):
                self.check_aborted()
                destination = target_root + dataset[len(source):]
                total_bytes += self.replicate_dataset(dataset, destination)
                sent += 1
                self.prune(dataset, destination)

        return "Replicated " + str(sent) + " dataset" + ("" if sent == 1 else "s") + ", " + format_bytes(total_bytes) + " sent"

    def replicate_dataset(self, dataset, destination):
        task = self.task
        options = task.get("options") or {}
        source_snaps = self.source.snapshots(dataset)
        if not source_snaps:
            raise TaskError(dataset + " has no snapshots")
        newest = source_snaps[-1][0]

        common = None
        if self.target.exists(destination):
            target_guids = {guid for _, guid in self.target.snapshots(destination)}
            for name, guid in reversed(source_snaps):
                if guid in target_guids:
                    common = name
                    break
            if common is None:
                if not options.get("resync"):
                    raise TaskError(destination + " exists but has no snapshot in common with " + dataset
                                    + ". Turn on \"Replicate from scratch if incremental is not possible\" to overwrite it.")
                self.log("No common snapshot with " + destination + ": replicating from scratch (overwrites the destination)")
                old = [name for name, _ in self.target.snapshots(destination)]
                if old:
                    self.log("Removing " + str(len(old)) + " snapshots of " + destination)
                    self.target.destroy_snapshots(destination, old)
            elif common == newest:
                self.log(dataset + ": already up to date")
                return 0

        send = ["zfs", "send"]
        if options.get("raw"):
            send.append("-w")
        else:
            if options.get("largeblock", True):
                send.append("-L")
            if options.get("embed", True):
                send.append("-e")
            if options.get("compressed", True):
                send.append("-c")
        if options.get("properties", True):
            send.append("-p")
        if common:
            send += ["-I", "@" + common]
        send.append(dataset + "@" + newest)

        recv = ["zfs", "receive", "-s"] if options.get("resumable") else ["zfs", "receive"]
        if options.get("mount") is not True:
            recv.append("-u")
        if options.get("rollback", True) or common is None:
            recv.append("-F")
        if options.get("properties", True):
            # A received mountpoint could hide the source's file systems after a reboot
            recv += ["-x", "mountpoint"]
        recv.append(destination)

        estimate = self.estimate(send)
        self.log(dataset + " -> " + destination + ": " + ("incremental from @" + common if common else "full") + " to @" + newest
                 + (" (about " + format_bytes(estimate) + ")" if estimate else ""))
        transferred = self.pipe(send, self.target.wrap(recv), estimate, dataset, destination)

        if options.get("readonly", True):
            self.target.run(["zfs", "set", "readonly=on", destination])
        return transferred

    def estimate(self, send):
        argv = send[:2] + ["-n", "-P"] + send[2:]
        result = subprocess.run(argv, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        for line in (result.stdout + "\n" + result.stderr).splitlines():
            parts = line.split()
            if len(parts) == 2 and parts[0] == "size" and parts[1].isdigit():
                return int(parts[1])
        return 0

    def pipe(self, send_argv, recv_argv, estimate, dataset, destination):
        """Copy zfs send to zfs receive, counting bytes for progress."""
        send = subprocess.Popen(send_argv, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        recv = subprocess.Popen(recv_argv, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
        self.children = [send, recv]
        done = 0
        base = self.state.get("bytes", 0)
        broken = False
        try:
            while True:
                if self.aborted:
                    raise Aborted()
                ready, _, _ = select.select([send.stdout], [], [], 1)
                if not ready:
                    if recv.poll() is not None:
                        broken = True
                        break
                    continue
                chunk = os.read(send.stdout.fileno(), CHUNK)
                if not chunk:
                    break
                try:
                    recv.stdin.write(chunk)
                except BrokenPipeError:
                    broken = True
                    break
                done += len(chunk)
                self.progress(done, estimate, dataset)
                self.state["bytes"] = base + done
        finally:
            try:
                recv.stdin.close()
            except BrokenPipeError:
                pass
            if broken and send.poll() is None:
                send.terminate()
            send_err = send.stderr.read().decode(errors="replace").strip()
            recv_err = recv.stderr.read().decode(errors="replace").strip()
            send.wait()
            recv.wait()
            self.children = []
        self.check_aborted()
        # When receive stopped first, send only failed because its pipe closed: report receive.
        # Otherwise a failed send is the cause, and receive only saw a cut-off stream.
        if send.returncode != 0 and not broken:
            raise TaskError("zfs send " + dataset + " failed: " + (send_err or "exit status " + str(send.returncode)))
        if recv.returncode != 0:
            raise TaskError("zfs receive into " + destination + " failed: " + (recv_err or "exit status " + str(recv.returncode)))
        if send.returncode != 0:
            raise TaskError("zfs send " + dataset + " failed: " + (send_err or "exit status " + str(send.returncode)))
        self.progress(done, estimate, dataset, force=True)
        self.save_state(bytes=base + done)
        return done

    def prune(self, dataset, destination):
        retention = self.task.get("retention") or {}
        for side, name, keep in ((self.source, dataset, retention.get("source", 0)),
                                 (self.target, destination, retention.get("target", 0))):
            if not keep:
                continue
            snapshots = [snap for snap, _ in side.snapshots(name)]
            owned = [snap for snap in snapshots if self.owned_re.match(snap)]
            # Never remove the newest snapshot: the next incremental starts from it
            expired = owned[:-keep] if len(owned) > keep else []
            if snapshots and snapshots[-1] in expired:
                expired.remove(snapshots[-1])
            if expired:
                self.log("Removing " + str(len(expired)) + " expired snapshot" + ("" if len(expired) == 1 else "s") + " of " + name)
                side.destroy_snapshots(name, expired)


def format_bytes(value):
    value = float(value)
    for unit in ("B", "KiB", "MiB", "GiB", "TiB"):
        if value < 1024 or unit == "TiB":
            return ("%d %s" % (value, unit)) if unit == "B" else ("%.2f %s" % (value, unit))
        value /= 1024
    return str(value)


def notify_alerts(task_id):
    """Let the email alerts decide whether to mail about this run. Never fails the run."""
    alerts = os.path.join(os.path.dirname(os.path.dirname(script_path())), "alerts", "zfs-alerts.py")
    if not os.path.exists(alerts):
        return
    try:
        subprocess.run([sys.executable, alerts, "replication", task_id], stdout=subprocess.DEVNULL,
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
        "Description=OpenZFS replication task %i",
        "After=zfs.target network-online.target",
        "Wants=network-online.target",
        "",
        "[Service]",
        "Type=oneshot",
        "ExecStart=" + sys.executable + " " + script_path() + " run %i",
        "Nice=10",
        "",
    ])


def timer_unit(task, calendar):
    name = re.sub(r"[^A-Za-z0-9 ._-]", "", str(task.get("name", task["id"])))
    return "\n".join([
        "# Generated by Cockpit ZFS Manager. Do not edit: changes are overwritten.",
        "[Unit]",
        "Description=Schedule for OpenZFS replication task " + name,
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


def write_if_changed(path, content):
    try:
        with open(path) as f:
            if f.read() == content:
                return False
    except OSError:
        pass
    with open(path + ".tmp", "w") as f:
        f.write(content)
    os.replace(path + ".tmp", path)
    return True


def check_calendar(expression):
    if not expression or "\n" in expression:
        raise TaskError("Schedule is empty")
    result = subprocess.run(["systemd-analyze", "calendar", expression], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    if result.returncode != 0:
        detail = result.stdout.strip().splitlines()[-1] if result.stdout.strip() else "not a valid calendar expression"
        raise TaskError("Invalid schedule \"" + expression + "\": " + detail)
    for line in result.stdout.splitlines():
        if "Next elapse:" in line:
            return line.split("Next elapse:", 1)[1].strip()
    return ""


def cmd_sync():
    tasks = load_config()
    for task in tasks:
        validate_task(task)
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

    # Forget the state of tasks that were deleted
    ids = {task["id"] for task in tasks}
    if os.path.isdir(STATE_DIR):
        for name in os.listdir(STATE_DIR):
            base = name.split(".", 1)[0]
            if base not in ids and (name.endswith(".json") or name.endswith(".log")):
                os.remove(os.path.join(STATE_DIR, name))
    print("OK")


def usec_to_iso(value):
    try:
        usec = int(value)
    except (TypeError, ValueError):
        return None
    if usec <= 0:
        return None
    return datetime.datetime.fromtimestamp(usec / 1e6).astimezone().isoformat(timespec="seconds")


def cmd_status():
    tasks = load_config()
    result = {}
    for task in tasks:
        task_id = task.get("id")
        if not TASK_ID_RE.match(str(task_id)):
            continue
        state = read_json(os.path.join(STATE_DIR, task_id + ".json"), {})
        service = UNIT_PREFIX + "@" + task_id + ".service"
        active = systemctl("show", service, "-p", "ActiveState", "--value", check=False).stdout.strip()
        if state.get("state") == "RUNNING" and active not in ("active", "activating"):
            # The runner was killed without recording a result (for example by a reboot)
            if not lock_held(task_id):
                state["state"] = "FAILED"
                state["message"] = state.get("message") or "Stopped unexpectedly"
        next_run = None
        if calendar_for(task) and task.get("enabled", True):
            timer = UNIT_PREFIX + "-" + task_id + ".timer"
            next_run = usec_to_iso(systemctl("show", timer, "-p", "NextElapseUSecRealtime", "--value", "--timestamp=unix", check=False).stdout.strip().lstrip("@"))
            if next_run is None:
                raw = systemctl("show", timer, "-p", "NextElapseUSecRealtime", "--value", check=False).stdout.strip()
                next_run = raw or None
        result[task_id] = {
            "state": state.get("state", "PENDING"),
            "running": active in ("active", "activating") or state.get("state") == "RUNNING" and lock_held(task_id),
            "started": state.get("started"),
            "finished": state.get("finished"),
            "message": state.get("message", ""),
            "progress": state.get("progress"),
            "history": state.get("history", []),
            "next": next_run,
        }
    print(json.dumps(result))


def lock_held(task_id):
    path = os.path.join(LOCK_DIR, "replication-" + task_id + ".lock")
    if not os.path.exists(path):
        return False
    with open(path, "w") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return True
        fcntl.flock(lock, fcntl.LOCK_UN)
    return False


def cmd_keygen():
    os.makedirs(SSH_DIR, mode=0o700, exist_ok=True)
    os.chmod(SSH_DIR, 0o700)
    if not os.path.exists(SSH_KEY):
        comment = "cockpit-zfs-replication@" + socket.gethostname()
        subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-C", comment, "-f", SSH_KEY], check=True,
                       stdout=subprocess.DEVNULL)
    with open(SSH_KEY + ".pub") as f:
        print(f.read().strip())


def cmd_test_ssh(host, port, user, sudo):
    if not HOST_RE.match(host) or host.startswith("-") or not USER_RE.match(user) or not port.isdigit():
        raise TaskError("Invalid host, port or user")
    if not os.path.exists(SSH_KEY):
        raise TaskError("No replication SSH key yet: create one first")
    argv = ["zfs", "list", "-H", "-o", "name", "-d", "0"]
    if sudo == "1":
        argv = ["sudo", "-n"] + argv
    result = subprocess.run(ssh_base(host, int(port), user) + ["--", remote_command(argv)],
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=60)
    if result.returncode != 0:
        raise TaskError(result.stderr.strip() or "ssh exited with status " + str(result.returncode))
    print(json.dumps({"pools": [line for line in result.stdout.splitlines() if line]}))


def main(argv):
    if len(argv) < 2:
        print(__doc__ or "usage: zfs-replicate.py COMMAND", file=sys.stderr)
        return 2
    command, args = argv[1], argv[2:]
    try:
        if command == "run" and len(args) == 1:
            return Runner(find_task(args[0])).run()
        if command == "start" and len(args) == 1:
            find_task(args[0])
            if lock_held(args[0]):
                raise TaskError("Task is already running")
            if not os.path.exists(os.path.join(UNIT_DIR, SERVICE_TEMPLATE)):
                cmd_sync()
            systemctl("start", "--no-block", UNIT_PREFIX + "@" + args[0] + ".service")
            print("OK")
            return 0
        if command == "stop" and len(args) == 1:
            find_task(args[0])
            systemctl("stop", "--no-block", UNIT_PREFIX + "@" + args[0] + ".service")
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
        if command == "keygen" and not args:
            cmd_keygen()
            return 0
        if command == "test-ssh" and len(args) == 4:
            cmd_test_ssh(*args)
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
