#!/usr/bin/env python3
#
# This file is part of Cockpit ZFS Manager.
#
# Cockpit ZFS Manager is free software; you can redistribute it and/or modify it
# under the terms of the GNU Lesser General Public License as published by the
# Free Software Foundation; either version 3 of the License, or (at your option)
# any later version.
#
# Email alerts. Uses only the Python standard library, zpool and systemd.
#
# Settings live in /etc/cockpit/zfs/alerts.json and are edited by the Alerts page. The SMTP
# password is kept apart in /etc/cockpit/zfs/alerts.secret, readable by root only.
#
# Alerts come from three places:
#   - the ZFS Event Daemon (ZED), through a zedlet installed in zed.d that runs "zed"
#   - a systemd timer that runs "check" every hour, for pool health and capacity
#   - the replication and backup runners, which run "replication <id>" or "backup <id>" when a task finishes
# Repeats of the same alert are held back for the configured interval.
#
# Commands:
#   sync                 install or remove the zedlet and the check timer to match the settings
#   status               print the setup state and the recently sent alerts as JSON
#   test                 send a test email
#   set-password         read the SMTP password from standard input (empty removes it)
#   zed                  handle the ZED event in the environment (run by the zedlet)
#   check                check pool health and capacity
#   replication <id>     mail about the last run of a replication task, if the settings ask
#   backup <id>          mail about the last run of an rsync or cloud sync task, if the settings ask

import datetime
import email.message
import email.utils
import fcntl
import json
import os
import re
import shutil
import smtplib
import socket
import ssl
import subprocess
import sys
import time

CONFIG_PATH = "/etc/cockpit/zfs/alerts.json"
SECRET_PATH = "/etc/cockpit/zfs/alerts.secret"
STATE_DIR = "/var/lib/cockpit-zfs-manager/alerts"
HISTORY_PATH = STATE_DIR + "/history.json"
RATELIMIT_PATH = STATE_DIR + "/ratelimit.json"
REPLICATION_CONFIG = "/etc/cockpit/zfs/replication.json"
REPLICATION_STATE = "/var/lib/cockpit-zfs-manager/replication"
BACKUP_CONFIG = "/etc/cockpit/zfs/backup.json"
BACKUP_STATE = "/var/lib/cockpit-zfs-manager/backup"
ZED_DIRS = ["/etc/zfs/zed.d", "/usr/local/etc/zfs/zed.d"]
ZEDLET = "all-cockpit-zfs-alerts.sh"
UNIT_DIR = "/etc/systemd/system"
CHECK_UNIT = "cockpit-zfs-alerts-check"
HISTORY_LENGTH = 50

DEFAULTS = {
    "enabled": False,
    "recipients": [],
    "sender": "",
    "method": "sendmail",
    "smtp": {"host": "", "port": 587, "security": "starttls", "user": ""},
    "events": {
        "faults": True,
        "errors": True,
        "scrub": False,
        "resilver": True,
        "capacity": True,
        "replication_failure": True,
        "replication_success": False,
        "backup_failure": True,
        "backup_success": False,
    },
    "capacity_threshold": 80,
    "interval": 3600,
}

EMAIL_RE = re.compile(r"^[^@\s<>,;\"]+@[^@\s<>,;\"]+$")
HOST_RE = re.compile(r"^[A-Za-z0-9._:\[\]-]+$")

# ZED event subclasses, by the setting that turns their alerts on
FAULT_EVENTS = {"statechange", "probe_failure", "vdev.no_replicas", "vdev.open_failed", "vdev.corrupt_data", "vdev.bad_label"}
ERROR_EVENTS = {"io", "checksum", "data", "deadman", "authentication", "delay"}
BAD_STATES = {"FAULTED", "DEGRADED", "REMOVED", "UNAVAIL"}


class AlertError(Exception):
    pass


# ---------------------------------------------------------------------------- settings and state

def now_iso():
    return datetime.datetime.now().astimezone().isoformat(timespec="seconds")


def read_json(path, default):
    try:
        with open(path) as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def write_json(path, data, mode=0o644):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w") as f:
        json.dump(data, f, indent=2)
        f.write("\n")
    os.chmod(tmp, mode)
    os.replace(tmp, path)


def load_config():
    data = read_json(CONFIG_PATH, {})
    config = json.loads(json.dumps(DEFAULTS))
    for key, value in data.items():
        if isinstance(config.get(key), dict) and isinstance(value, dict):
            config[key].update(value)
        elif key in config:
            config[key] = value
    return config


def validate(config):
    recipients = config.get("recipients")
    if not isinstance(recipients, list) or not recipients:
        raise AlertError("No recipient email address")
    for address in recipients + ([config["sender"]] if config.get("sender") else []):
        if not isinstance(address, str) or not EMAIL_RE.match(address):
            raise AlertError("Invalid email address: " + str(address))
    if config.get("method") not in ("sendmail", "smtp"):
        raise AlertError("Unknown delivery method")
    if config["method"] == "smtp":
        smtp = config.get("smtp") or {}
        if not HOST_RE.match(str(smtp.get("host", ""))):
            raise AlertError("Invalid SMTP server")
        if not isinstance(smtp.get("port"), int) or not 0 < smtp["port"] < 65536:
            raise AlertError("Invalid SMTP port")
        if smtp.get("security") not in ("starttls", "ssl", "none"):
            raise AlertError("Invalid SMTP security")


def hostname():
    return socket.getfqdn() or socket.gethostname()


class Locked:
    """Serialize updates of the state files: ZED can run several zedlets at once."""

    def __enter__(self):
        os.makedirs(STATE_DIR, exist_ok=True)
        self.file = open(os.path.join(STATE_DIR, ".lock"), "w")
        fcntl.flock(self.file, fcntl.LOCK_EX)
        return self

    def __exit__(self, *exc):
        fcntl.flock(self.file, fcntl.LOCK_UN)
        self.file.close()


def rate_limited(key, interval):
    """True when an alert with this key was sent less than interval seconds ago, else note it as sent now."""
    if interval <= 0:
        return False
    with Locked():
        limits = read_json(RATELIMIT_PATH, {})
        now = time.time()
        limits = {k: v for k, v in limits.items() if isinstance(v, (int, float)) and now - v < max(interval, 86400)}
        if key in limits and now - limits[key] < interval:
            return True
        limits[key] = now
        write_json(RATELIMIT_PATH, limits)
    return False


def record(subject, error=None):
    with Locked():
        history = read_json(HISTORY_PATH, [])
        if not isinstance(history, list):
            history = []
        history.insert(0, {"time": now_iso(), "subject": subject, "ok": error is None, "error": error})
        write_json(HISTORY_PATH, history[:HISTORY_LENGTH])


# ---------------------------------------------------------------------------- sending

def find_sendmail():
    return shutil.which("sendmail", path="/usr/sbin:/usr/bin:/usr/lib:/sbin:/bin:/usr/local/sbin")


def build_message(config, subject, body):
    message = email.message.EmailMessage()
    host = hostname()
    sender = config.get("sender")
    if not sender:
        user = (config.get("smtp") or {}).get("user", "") if config.get("method") == "smtp" else ""
        sender = user if EMAIL_RE.match(user or "") else "zfs@" + host
    message["Subject"] = "[" + host + "] " + subject
    message["From"] = email.utils.formataddr(("OpenZFS on " + host, sender))
    message["To"] = ", ".join(config["recipients"])
    message["Date"] = email.utils.formatdate(localtime=True)
    message["Message-ID"] = email.utils.make_msgid(domain=sender.split("@", 1)[1])
    message["Auto-Submitted"] = "auto-generated"
    message.set_content(body + "\n\n-- \nSent by Cockpit ZFS Manager on " + host + "\n")
    return message


def deliver(config, message):
    if config["method"] == "sendmail":
        sendmail = find_sendmail()
        if not sendmail:
            raise AlertError("sendmail was not found: install a mail transfer agent (such as Postfix or msmtp-mta) or use an SMTP server")
        result = subprocess.run([sendmail, "-t", "-i"], input=message.as_bytes(), stdout=subprocess.PIPE,
                                stderr=subprocess.STDOUT, timeout=120)
        if result.returncode != 0:
            raise AlertError("sendmail failed: " + result.stdout.decode(errors="replace").strip()[-500:])
        return

    smtp = config["smtp"]
    password = ""
    try:
        with open(SECRET_PATH) as f:
            password = f.read().rstrip("\n")
    except OSError:
        pass
    try:
        context = ssl.create_default_context()
        if smtp["security"] == "ssl":
            server = smtplib.SMTP_SSL(smtp["host"], smtp["port"], timeout=30, context=context)
        else:
            server = smtplib.SMTP(smtp["host"], smtp["port"], timeout=30)
        with server:
            server.ehlo()
            if smtp["security"] == "starttls":
                server.starttls(context=context)
                server.ehlo()
            if smtp.get("user"):
                server.login(smtp["user"], password)
            server.send_message(message)
    except (smtplib.SMTPException, OSError, ssl.SSLError) as error:
        raise AlertError("SMTP: " + (str(error) or type(error).__name__))


def send(config, subject, body, raise_errors=False):
    try:
        validate(config)
        deliver(config, build_message(config, subject, body))
    except (AlertError, subprocess.SubprocessError) as error:
        record(subject, str(error))
        if raise_errors:
            raise AlertError(str(error))
        print("Alert not sent: " + str(error), file=sys.stderr)
        return False
    record(subject)
    return True


# ---------------------------------------------------------------------------- alerts

def zpool(*args):
    try:
        result = subprocess.run(["zpool"] + list(args), stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, timeout=60,
                                env=dict(os.environ, PATH=os.environ.get("PATH", "") + ":/usr/local/sbin:/usr/sbin:/sbin"))
        return result.stdout.strip()
    except (OSError, subprocess.SubprocessError) as error:
        return "zpool " + " ".join(args) + " could not be run: " + str(error)


def pool_status(pool):
    return ("\n\nzpool status " + pool + ":\n\n" + zpool("status", "-v", pool)) if pool else ""


def cmd_zed():
    config = load_config()
    if not config["enabled"]:
        return 0
    env = os.environ
    subclass = env.get("ZEVENT_SUBCLASS", "")
    pool = env.get("ZEVENT_POOL", "")
    vdev = env.get("ZEVENT_VDEV_PATH") or env.get("ZEVENT_VDEV_GUID", "")
    state = env.get("ZEVENT_VDEV_STATE_STR", "")
    events = config["events"]

    if subclass in FAULT_EVENTS:
        if not events.get("faults") or (subclass == "statechange" and state not in BAD_STATES):
            return 0
        subject = "Pool " + pool + ": device " + (os.path.basename(vdev) or "?") + " is " + (state or subclass.replace("_", " "))
        key = "fault:" + pool + ":" + vdev + ":" + (state or subclass)
    elif subclass in ERROR_EVENTS:
        if not events.get("errors"):
            return 0
        names = {"io": "I/O errors", "checksum": "checksum errors", "data": "data errors (files may be damaged)",
                 "deadman": "a stalled I/O request", "authentication": "authentication (encryption) errors", "delay": "slow I/O"}
        subject = "Pool " + pool + ": " + names.get(subclass, subclass) + ((" on " + os.path.basename(vdev)) if vdev else "")
        key = "error:" + pool + ":" + vdev + ":" + subclass
    elif subclass == "scrub_finish" and events.get("scrub"):
        subject = "Pool " + pool + ": scrub finished"
        key = None
    elif subclass == "resilver_finish" and events.get("resilver"):
        subject = "Pool " + pool + ": resilver finished"
        key = None
    else:
        return 0

    if key and rate_limited(key, int(config.get("interval") or 0)):
        return 0

    details = "\n".join("  " + k[len("ZEVENT_"):].lower() + ": " + v for k, v in sorted(env.items())
                        if k.startswith("ZEVENT_") and v and k not in ("ZEVENT_EID",))
    body = "ZFS reported an event on " + hostname() + ".\n\n" + subject + "\n\nEvent details:\n" + details + pool_status(pool)
    send(config, subject, body)
    return 0


def cmd_check():
    config = load_config()
    if not config["enabled"]:
        return 0
    events = config["events"]
    threshold = int(config.get("capacity_threshold") or 0)
    output = zpool("list", "-H", "-p", "-o", "name,health,capacity")
    for line in output.splitlines():
        parts = line.split("\t")
        if len(parts) != 3:
            continue
        pool, health, capacity = parts
        if events.get("faults") and health != "ONLINE":
            # A pool that stays unhealthy is reported again once a day
            if not rate_limited("health:" + pool + ":" + health, max(int(config.get("interval") or 0), 86400)):
                subject = "Pool " + pool + " is " + health
                send(config, subject, "The storage pool " + pool + " on " + hostname() + " is " + health + "." + pool_status(pool))
        try:
            used = int(capacity.rstrip("%"))
        except ValueError:
            continue
        if events.get("capacity") and threshold > 0 and used >= threshold:
            level = "critical" if used >= 95 else "high"
            if not rate_limited("capacity:" + pool + ":" + level, 86400):
                subject = "Pool " + pool + " is " + str(used) + "% full"
                body = ("The storage pool " + pool + " on " + hostname() + " is " + str(used) + "% full (the alert threshold is "
                        + str(threshold) + "%).\n\nZFS slows down as a pool fills up. Free space by removing data or snapshots, "
                        + "or add capacity.\n\n" + zpool("list", "-o", "name,size,allocated,free,capacity,health", pool))
                send(config, subject, body)
    return 0


# What each kind of task is called in mails, where its settings and state live, and which events it uses
TASK_KINDS = {
    "replication": {"config": lambda: REPLICATION_CONFIG, "state": lambda: REPLICATION_STATE, "event": "replication"},
    "backup": {"config": lambda: BACKUP_CONFIG, "state": lambda: BACKUP_STATE, "event": "backup"},
}
BACKUP_TYPE_NAMES = {"rsync": "Rsync", "cloud": "Cloud sync"}


def cmd_task(kind, task_id):
    config = load_config()
    if not config["enabled"] or not re.match(r"^[a-z0-9]{1,32}$", task_id):
        return 0
    info = TASK_KINDS[kind]
    state_dir = info["state"]()
    tasks = read_json(info["config"](), {}).get("tasks", [])
    task = next((t for t in tasks if isinstance(t, dict) and t.get("id") == task_id), {"name": task_id})
    state = read_json(os.path.join(state_dir, task_id + ".json"), {})
    status = state.get("state")
    name = str(task.get("name", task_id))
    label = "Replication" if kind == "replication" else BACKUP_TYPE_NAMES.get(task.get("type"), "Backup")
    what = label + " task " + name
    history = state.get("history") or []
    previous = history[1]["state"] if len(history) > 1 and isinstance(history[1], dict) else None
    failure_event, success_event = info["event"] + "_failure", info["event"] + "_success"
    rate_key = kind + ":" + task_id

    if status == "SUCCESS":
        if events_on(config, success_event):
            send(config, what + " finished",
                 "The " + what[0].lower() + what[1:] + " finished.\n\n" + (state.get("message") or "") + log_tail(state_dir, task_id))
        elif previous in ("FAILED", "ABORTED") and events_on(config, failure_event):
            send(config, what + " works again",
                 "The " + what[0].lower() + what[1:] + " finished after an earlier run failed.\n\n" + (state.get("message") or ""))
    elif status in ("FAILED", "ABORTED") and events_on(config, failure_event):
        # A task that keeps failing is reported when it starts failing and then once per interval
        if previous == status and rate_limited(rate_key, int(config.get("interval") or 0)):
            return 0
        if previous != status:
            rate_limited(rate_key, int(config.get("interval") or 0))
        word = "failed" if status == "FAILED" else "was stopped"
        send(config, what + " " + word,
             "The " + what[0].lower() + what[1:] + " " + word + ".\n\n" + (state.get("message") or "") + log_tail(state_dir, task_id))
    return 0


def events_on(config, name):
    return bool(config["events"].get(name))


def log_tail(state_dir, task_id, lines=40):
    try:
        with open(os.path.join(state_dir, task_id + ".log")) as f:
            tail = f.read().splitlines()[-lines:]
    except OSError:
        return ""
    return "\n\nLog of the run:\n\n" + "\n".join(tail)


def cmd_test():
    config = load_config()
    send(config, "Test email", "This is a test email from Cockpit ZFS Manager on " + hostname() + ".\n\n"
         + "Email alerts are " + ("on" if config["enabled"] else "off") + ".\n\n" + zpool("list"), raise_errors=True)
    print("OK")


def cmd_set_password():
    password = sys.stdin.read().rstrip("\n")
    if not password:
        if os.path.exists(SECRET_PATH):
            os.remove(SECRET_PATH)
        print("OK")
        return
    os.makedirs(os.path.dirname(SECRET_PATH), exist_ok=True)
    fd = os.open(SECRET_PATH + ".tmp", os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        f.write(password + "\n")
    os.chmod(SECRET_PATH + ".tmp", 0o600)
    os.replace(SECRET_PATH + ".tmp", SECRET_PATH)
    print("OK")


# ---------------------------------------------------------------------------- setup

def script_path():
    return os.path.realpath(__file__)


def zed_dir():
    for path in ZED_DIRS:
        if os.path.isdir(path):
            return path
    return None


def systemctl(*args):
    return subprocess.run(["systemctl"] + list(args), stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)


def write_if_changed(path, content, mode=0o644):
    try:
        with open(path) as f:
            if f.read() == content and (os.stat(path).st_mode & 0o777) == mode:
                return False
    except OSError:
        pass
    with open(path + ".tmp", "w") as f:
        f.write(content)
    os.chmod(path + ".tmp", mode)
    os.replace(path + ".tmp", path)
    return True


def zedlet():
    return "\n".join([
        "#!/bin/sh",
        "# Generated by Cockpit ZFS Manager. Do not edit: changes are overwritten.",
        "# Sends email alerts for ZFS events, as set on the Alerts page.",
        "exec " + sys.executable + " " + script_path() + " zed",
        "",
    ])


def check_units():
    service = "\n".join([
        "# Generated by Cockpit ZFS Manager. Do not edit: changes are overwritten.",
        "[Unit]",
        "Description=OpenZFS pool health and capacity alerts",
        "After=zfs.target",
        "",
        "[Service]",
        "Type=oneshot",
        "ExecStart=" + sys.executable + " " + script_path() + " check",
        "",
    ])
    timer = "\n".join([
        "# Generated by Cockpit ZFS Manager. Do not edit: changes are overwritten.",
        "[Unit]",
        "Description=Hourly OpenZFS pool health and capacity alerts",
        "",
        "[Timer]",
        "OnCalendar=hourly",
        "RandomizedDelaySec=300",
        "Persistent=true",
        "",
        "[Install]",
        "WantedBy=timers.target",
        "",
    ])
    return service, timer


def reload_zed():
    # ZED rescans zed.d when it receives SIGHUP
    systemctl("kill", "--signal=HUP", "zfs-zed.service")


def cmd_sync():
    config = load_config()
    if config["enabled"]:
        validate(config)

    directory = zed_dir()
    if directory:
        path = os.path.join(directory, ZEDLET)
        if config["enabled"]:
            if write_if_changed(path, zedlet(), 0o755):
                reload_zed()
        elif os.path.exists(path):
            os.remove(path)
            reload_zed()

    service_path = os.path.join(UNIT_DIR, CHECK_UNIT + ".service")
    timer_path = os.path.join(UNIT_DIR, CHECK_UNIT + ".timer")
    if config["enabled"]:
        service, timer = check_units()
        changed = write_if_changed(service_path, service)
        changed = write_if_changed(timer_path, timer) or changed
        if changed:
            systemctl("daemon-reload")
        result = systemctl("enable", "--now", CHECK_UNIT + ".timer")
        if result.returncode != 0:
            raise AlertError("The check timer could not be enabled: " + result.stdout.strip())
    elif os.path.exists(timer_path) or os.path.exists(service_path):
        systemctl("disable", "--now", CHECK_UNIT + ".timer")
        for path in (timer_path, service_path):
            if os.path.exists(path):
                os.remove(path)
        systemctl("daemon-reload")
    print("OK")


def cmd_status():
    config = load_config()
    directory = zed_dir()
    zed_active = systemctl("is-active", "zfs-zed.service").stdout.strip()
    print(json.dumps({
        "zed": {
            "directory": directory,
            "installed": bool(directory and os.path.exists(os.path.join(directory, ZEDLET))),
            "active": zed_active == "active",
        },
        "timer": systemctl("is-active", CHECK_UNIT + ".timer").stdout.strip() == "active",
        "sendmail": find_sendmail(),
        "password": os.path.exists(SECRET_PATH),
        "enabled": config["enabled"],
        "history": read_json(HISTORY_PATH, [])[:20],
    }))


def main(argv):
    if len(argv) < 2:
        print("usage: zfs-alerts.py COMMAND", file=sys.stderr)
        return 2
    command, args = argv[1], argv[2:]
    try:
        if command == "sync" and not args:
            cmd_sync()
        elif command == "status" and not args:
            cmd_status()
        elif command == "test" and not args:
            cmd_test()
        elif command == "set-password" and not args:
            cmd_set_password()
        elif command == "zed" and not args:
            return cmd_zed()
        elif command == "check" and not args:
            return cmd_check()
        elif command in TASK_KINDS and len(args) == 1:
            return cmd_task(command, args[0])
        else:
            print("Unknown command: " + " ".join(argv[1:]), file=sys.stderr)
            return 2
    except AlertError as error:
        print(str(error), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
