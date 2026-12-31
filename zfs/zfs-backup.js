/*
 * This file is part of Cockpit ZFS Manager.
 *
 * Cockpit ZFS Manager is free software; you can redistribute it and/or modify it
 * under the terms of the GNU Lesser General Public License as published by the
 * Free Software Foundation; either version 3 of the License, or (at your option)
 * any later version.
 *
 * Cockpit ZFS Manager is distributed in the hope that it will be useful, but
 * WITHOUT ANY WARRANTY; without even the implied warranty of MERCHANTABILITY or
 * FITNESS FOR A PARTICULAR PURPOSE. See the GNU Lesser General Public License for
 * more details.
 *
 * You should have received a copy of the GNU Lesser General Public License along
 * with Cockpit ZFS Manager; If not, see <http://www.gnu.org/licenses/>.
 */

//Rsync Tasks, Cloud Sync Tasks and Cloud Credentials. The tasks are run by backup/zfs-backup.py
//through systemd. Secrets (cloud keys, rsync module passwords, encryption passwords) are handed to
//that script and never read back: the page only learns whether one is set.

const zfsBackup = {
    configPath: "/etc/cockpit/zfs/backup.json",
    ready: false,
    loaded: false,
    kind: "rsync",
    tasks: [],
    status: {},
    secretStatus: {},
    credentials: [],
    credentialsLoaded: false,
    s3providers: {},
    mountpoints: [],
    editing: null,
    editingCredential: null,
    pollTimer: null
};

const zfsBackupModuleRe = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const zfsBackupBucketRe = /^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/;
const zfsBackupStorageClassRe = /^[A-Z_]{1,40}$/;
const zfsBackupAccountRe = /^[A-Za-z0-9._-]{1,200}$/;
const zfsBackupEndpointRe = /^(https?:\/\/)?[A-Za-z0-9._:\[\]-]+(\/[A-Za-z0-9._~\/-]*)?$/;

const zfsBackupProviders = {
    s3: "Amazon S3 or S3-compatible",
    b2: "Backblaze B2",
    azureblob: "Microsoft Azure Blob Storage"
};

const zfsBackupEndpointHints = {
    AWS: "Leave empty for Amazon S3",
    Wasabi: "s3.us-east-1.wasabisys.com",
    Cloudflare: "https://<account id>.r2.cloudflarestorage.com",
    DigitalOcean: "nyc3.digitaloceanspaces.com",
    Minio: "http://minio.example.com:9000",
    Ceph: "https://ceph.example.com",
    Other: "https://s3.example.com"
};

const zfsBackupRsyncOptions = [
    { key: "archive", label: "Archive mode", help: "rsync -a: recurse and keep permissions, times, owners, groups, symbolic links and device files. Needs root on the receiving side to keep owners.", default: true },
    { key: "recursive", label: "Recursive", help: "Copy directories and their contents. Always on in archive mode.", default: true, notArchive: true },
    { key: "times", label: "Keep modification times", help: "Always on in archive mode. Without it, every file is copied again on every run.", default: true, notArchive: true },
    { key: "permissions", label: "Keep permissions", help: "Always on in archive mode.", default: false, notArchive: true },
    { key: "compress", label: "Compress during transfer", help: "Saves bandwidth over slow links, costs CPU.", default: true },
    { key: "delete", label: "Delete files that are not in the source", help: "Makes the destination an exact copy. Files removed from the source are removed from the destination too.", default: false },
    { key: "xattrs", label: "Keep extended attributes", default: false },
    { key: "acls", label: "Keep ACLs", default: false },
    { key: "hardlinks", label: "Keep hard links", help: "Can use a lot of memory with many files.", default: false },
    { key: "sparse", label: "Handle sparse files efficiently", default: false },
    { key: "delayUpdates", label: "Delay updates", help: "Put changed files in place at the end of the run, so the destination is not half updated while it runs.", default: false },
    { key: "numericIds", label: "Keep numeric user and group IDs", help: "Do not map owners by name.", default: false }
];

const zfsBackupCloudModes = {
    sync: "Sync (make the destination match, deleting files not in the source)",
    copy: "Copy (add new and changed files, never delete)",
    move: "Move (copy, then delete the source files)"
};

//#region Helpers

function FnBackupRun(args, input) {
    return FnPackageScriptRun("backup/zfs-backup.py", args, input);
}

function FnBackupNewId(existing) {
    let id = "";
    let bytes = new Uint8Array(8);

    window.crypto.getRandomValues(bytes);
    bytes.forEach(b => id += "0123456789abcdefghijklmnopqrstuv"[b % 32]);

    return (existing.some(item => item.id === id) ? FnBackupNewId(existing) : id);
}

function FnBackupAlert(status, title, description) {
    FnDisplayAlert({ status: status, title: title, description: description, breakword: true }, { name: "backup", id: null, timeout: (status === "danger" ? 6 : 4) });
}

function FnBackupKindName(kind) {
    return (kind === "cloud" ? "Cloud sync task" : "Rsync task");
}

function FnBackupCredentialName(id) {
    let credential = zfsBackup.credentials.find(c => c.id === id);

    return (credential ? credential.name : "(missing credential)");
}

function FnBackupRemoteText(task) {
    if (task.type === "cloud") {
        let cloud = task.cloud || {};

        return FnBackupCredentialName(cloud.credential) + ": " + cloud.bucket + (cloud.folder ? "/" + cloud.folder : "");
    }

    let rsync = task.rsync || {};

    if (rsync.mode === "module") {
        return "rsync://" + (rsync.user ? rsync.user + "@" : "") + rsync.host + (rsync.port && rsync.port !== 873 ? ":" + rsync.port : "") + "/" + rsync.module + (rsync.remotePath ? "/" + rsync.remotePath : "");
    }

    return rsync.user + "@" + rsync.host + (rsync.port && rsync.port !== 22 ? ":" + rsync.port : "") + ":" + rsync.remotePath;
}

function FnBackupDirectionText(task) {
    let text = (task.direction === "pull" ? "Pull" : "Push");

    if (task.type === "cloud" && task.cloud) {
        text += " (" + task.cloud.mode + ")";
    }

    return text;
}

function FnBackupSecret(taskId, field) {
    return !!(zfsBackup.secretStatus[taskId] && zfsBackup.secretStatus[taskId][field]);
}

//Mounted file systems, suggested as local paths
function FnBackupMountpointsLoad() {
    return new Promise(resolve => {
        FnSpawn(["/sbin/zfs", "list", "-H", "-o", "mountpoint,mounted", "-t", "filesystem", "-s", "mountpoint"], { superuser: "try", err: "ignore" })
            .done(function (data) {
                zfsBackup.mountpoints = (data || "").split("\n").map(l => l.split("\t")).filter(p => p[1] === "yes" && p[0].startsWith("/") && p[0] !== "/").map(p => p[0]);
                resolve();
            })
            .fail(() => resolve());
    });
}

//#endregion

//#region Load and list tasks

function FnBackupLoad(kind) {
    zfsBackup.kind = kind;

    if (!zfsBackup.ready) {
        return Promise.resolve();
    }

    $("#spinner-" + FnBackupSectionName(kind)).removeClass("hidden");

    return FnFileRead(zfsBackup.configPath)
        .then(function (content) {
            let config = {};

            try {
                config = (content ? JSON.parse(content) : {});
            } catch (error) {
                FnBackupAlert("danger", "Backup tasks could not be read", zfsBackup.configPath + " is not valid JSON");
            }

            zfsBackup.tasks = (Array.isArray(config.tasks) ? config.tasks.filter(t => t && typeof t === "object") : []);
            zfsBackup.loaded = true;

            return Promise.all([FnBackupStatusGet(), FnBackupCredentialsGet()]);
        })
        .catch(function (error) {
            zfsBackup.tasks = [];
            FnBackupAlert("danger", "Backup tasks could not be loaded", (error && error.message) || String(error));
        })
        .finally(function () {
            $("#spinner-" + FnBackupSectionName(kind)).addClass("hidden");
            FnBackupRender();
        });
}

function FnBackupSectionName(kind) {
    return (kind === "cloud" ? "cloudsync" : "rsync");
}

function FnBackupStatusGet() {
    if (zfsBackup.tasks.length === 0) {
        zfsBackup.status = {};
        return Promise.resolve();
    }

    return FnBackupRun(["status"])
        .then(function (data) {
            try {
                zfsBackup.status = JSON.parse(data);
            } catch (error) {
                zfsBackup.status = {};
            }
        })
        .catch(function (error) {
            console.warn("Backup, Status: Failed, Message: " + error.message);
        })
        .finally(function () {
            FnBackupPollSchedule();
        });
}

function FnBackupPollSchedule() {
    FnBackupPollStop();

    if ($("#section-" + FnBackupSectionName(zfsBackup.kind)).hasClass("hidden")) {
        return;
    }

    let running = Object.values(zfsBackup.status).some(s => s.running);

    zfsBackup.pollTimer = setTimeout(function () {
        if (document.hidden) {
            FnBackupPollSchedule();
            return;
        }

        FnBackupStatusGet().then(FnBackupRender);
    }, (running ? 3000 : 30000));
}

function FnBackupPollStop() {
    if (zfsBackup.pollTimer) {
        clearTimeout(zfsBackup.pollTimer);
        zfsBackup.pollTimer = null;
    }
}

function FnBackupStateLabel(status) {
    if (!status || (!status.running && (!status.state || status.state === "PENDING"))) {
        return `<span class="zfs-repl-state zfs-repl-state-pending">Not run yet</span>`;
    }

    let dry = (status.dryRun ? " (dry run)" : "");

    if (status.running) {
        let progress = status.progress;
        let detail = "";

        if (progress && progress.total) {
            detail = " " + Math.min(99, Math.floor(progress.bytes / progress.total * 100)) + " %";
        } else if (progress && progress.bytes) {
            detail = " " + FnReplicationBytes(progress.bytes);
        }

        return `<span class="zfs-repl-state zfs-repl-state-running" title="${FnEscapeHtml(progress && progress.detail ? progress.detail : "Running")}"><span class="spinner spinner-xs spinner-inline"></span> Running${FnEscapeHtml(dry + detail)}</span>`;
    }

    switch (status.state) {
        case "SUCCESS":
            return `<span class="zfs-repl-state zfs-repl-state-success" title="${FnEscapeHtml(status.message)}"><span class="fa fa-check-circle"></span> Finished${FnEscapeHtml(dry)}</span>`;
        case "FAILED":
            return `<span class="zfs-repl-state zfs-repl-state-failed" title="${FnEscapeHtml(status.message)}"><span class="fa fa-exclamation-circle"></span> Failed${FnEscapeHtml(dry)}</span>`;
        case "ABORTED":
            return `<span class="zfs-repl-state zfs-repl-state-aborted" title="${FnEscapeHtml(status.message)}"><span class="fa fa-exclamation-triangle"></span> Stopped${FnEscapeHtml(dry)}</span>`;
        default:
            return `<span class="zfs-repl-state zfs-repl-state-pending">${FnEscapeHtml(status.state)}</span>`;
    }
}

function FnBackupRender() {
    let kind = zfsBackup.kind;
    let tbody = $("#tbody-" + FnBackupSectionName(kind));
    let admin = zfsmanager.user.admin;
    let tasks = zfsBackup.tasks.filter(t => t.type === kind);

    tbody.empty();

    if (!zfsBackup.loaded) {
        return;
    }

    if (tasks.length === 0) {
        tbody.append(`
            <tr class="zfs-repl-empty"><td colspan="10">
                <div class="zfs-repl-empty-title">${kind === "cloud" ? "No cloud sync tasks" : "No rsync tasks"}</div>
                <div>${kind === "cloud"
                ? "Cloud sync copies a directory to or from a bucket on Amazon S3, an S3-compatible service, Backblaze B2 or Azure Blob Storage, optionally encrypted. Add a credential under Cloud Credentials first."
                : "Rsync copies a directory to or from another system over SSH or to an rsync daemon, on a schedule. Unlike replication, the other system does not need ZFS."}</div>
            </td></tr>
        `);
        return;
    }

    tasks.forEach(function (task) {
        let status = zfsBackup.status[task.id];
        let enabled = (task.enabled !== false);
        let scheduled = ((task.schedule && task.schedule.preset) || "manual") !== "manual";
        let running = !!(status && status.running);
        let id = FnEscapeHtml(task.id);
        let last = (status && (status.finished || status.started) ? FnReplicationDate(status.finished || status.started) : "Never");
        let next = (!scheduled ? `<span class="zfs-repl-muted">Manual</span>` : (!enabled ? `<span class="zfs-repl-muted">Disabled</span>` : FnEscapeHtml(status && status.next ? FnReplicationDate(status.next) : "")));
        let can = (admin ? "" : " disabled");
        let canIdle = (admin && !running ? "" : " disabled");

        tbody.append(`
            <tr data-task-id="${id}">
                <td><span class="table-ct-head">Name:</span><strong>${FnEscapeHtml(task.name)}</strong></td>
                <td><span class="table-ct-head">Local Path:</span>${FnEscapeHtml(task.path)}${task.snapshot ? ` <span class="zfs-repl-muted" title="Copied from a ZFS snapshot taken at the start of each run">(snapshot)</span>` : ""}</td>
                <td><span class="table-ct-head">Direction:</span>${FnEscapeHtml(FnBackupDirectionText(task))}</td>
                <td><span class="table-ct-head">Remote:</span><span class="zfs-bk-remote">${FnEscapeHtml(FnBackupRemoteText(task))}</span>${task.type === "cloud" && task.cloud && task.cloud.encryption ? ` <span class="fa fa-lock" title="Encrypted"></span>` : ""}</td>
                <td><span class="table-ct-head">Schedule:</span>${FnEscapeHtml(FnReplicationScheduleText(task))}</td>
                <td><span class="table-ct-head">Next Run:</span>${next}</td>
                <td><span class="table-ct-head">Last Run:</span>${FnEscapeHtml(last)}</td>
                <td><span class="table-ct-head">State:</span><a class="zfs-bk-log-link" data-task-id="${id}" tabindex="-1">${FnBackupStateLabel(status)}</a></td>
                <td><span class="table-ct-head">Enabled:</span>
                    <label class="onoff-ct zfs-bk-enabled${scheduled ? "" : " hidden"}" title="${enabled ? "Disable" : "Enable"} the schedule"><input type="checkbox" data-task-id="${id}"${enabled ? " checked" : ""}${admin ? "" : " disabled"}><span class="switch-toggle"></span></label>
                </td>
                <td class="listing-ct-actionsmenu">
                    <div class="dropdown dropdown-kebab-pf">
                        <button id="btn-backup-dropdown-${id}" aria-expanded="false" aria-haspopup="true" class="btn btn-default dropdown-toggle" data-toggle="dropdown" tabIndex="-1" type="button">
                            <span class="fa fa-ellipsis-v"></span>
                        </button>
                        <ul class="dropdown-menu dropdown-menu-right" aria-labelledby="btn-backup-dropdown-${id}">
                            ${running
                ? `<li><a class="zfs-bk-action${can}" data-action="stop" data-task-id="${id}" tabindex="-1">Stop</a></li>`
                : `<li><a class="zfs-bk-action${can}" data-action="run" data-task-id="${id}" tabindex="-1">Run Now</a></li>
                   <li><a class="zfs-bk-action${can}" data-action="dryrun" data-task-id="${id}" tabindex="-1" title="Show what would be copied or deleted, without changing anything">Dry Run</a></li>`}
                            <li class="divider" role="separator"></li>
                            <li><a class="zfs-bk-action${canIdle}" data-action="edit" data-task-id="${id}" tabindex="-1">Edit</a></li>
                            <li><a class="zfs-bk-action${can}" data-action="restore" data-task-id="${id}" tabindex="-1" title="Add a task that copies the data back the other way">${task.direction === "pull" ? "Add Reverse Task" : "Restore"}</a></li>
                            <li><a class="zfs-bk-action" data-action="log" data-task-id="${id}" tabindex="-1">View Log</a></li>
                            <li class="divider" role="separator"></li>
                            <li><a class="zfs-bk-action${canIdle}" data-action="delete" data-task-id="${id}" tabindex="-1">Delete</a></li>
                        </ul>
                    </div>
                </td>
            </tr>
        `);
    });
}

$(document).on("click", "#btn-rsync-refresh, #btn-cloudsync-refresh", function () {
    FnBackupLoad(zfsBackup.kind);
});

$(document).on("click", ".zfs-bk-action", function (event) {
    event.preventDefault();

    if ($(this).hasClass("disabled")) {
        return;
    }

    let task = zfsBackup.tasks.find(t => t.id === $(this).attr("data-task-id"));

    if (!task) {
        return;
    }

    switch ($(this).attr("data-action")) {
        case "run":
            FnBackupStart(task, false);
            break;
        case "dryrun":
            FnBackupStart(task, true);
            break;
        case "stop":
            FnBackupStop(task);
            break;
        case "edit":
            FnBackupTaskModalOpen(task.type, task);
            break;
        case "restore":
            FnBackupTaskModalOpen(task.type, FnBackupReverseTask(task), { reverseOf: task });
            break;
        case "log":
            FnBackupLogModalOpen(task);
            break;
        case "delete":
            FnBackupDeleteModalOpen(task);
            break;
    }
});

$(document).on("click", ".zfs-bk-log-link", function (event) {
    event.preventDefault();

    let task = zfsBackup.tasks.find(t => t.id === $(this).attr("data-task-id"));

    if (task) {
        FnBackupLogModalOpen(task);
    }
});

$(document).on("change", ".zfs-bk-enabled input", function () {
    let input = $(this);
    let task = zfsBackup.tasks.find(t => t.id === input.attr("data-task-id"));

    if (!task) {
        return;
    }

    let updated = Object.assign({}, task, { enabled: input.prop("checked") });

    input.prop("disabled", true);

    FnBackupTaskSave(updated)
        .then(() => FnBackupAlert("success", FnBackupKindName(task.type) + " " + (updated.enabled ? "enabled" : "disabled"), task.name))
        .catch(function (error) {
            input.prop("checked", !updated.enabled);
            FnBackupAlert("danger", FnBackupKindName(task.type) + " could not be changed", error.message);
        })
        .finally(() => FnBackupLoad(zfsBackup.kind));
});

function FnBackupStart(task, dryRun) {
    FnBackupRun(["start", task.id].concat(dryRun ? ["--dry-run"] : []))
        .then(() => FnBackupAlert("info", (dryRun ? "Dry run started" : FnBackupKindName(task.type) + " started"), task.name + (dryRun ? ": nothing is changed. See the log for what a run would do." : "")))
        .catch(error => FnBackupAlert("danger", FnBackupKindName(task.type) + " could not be started", error.message))
        .finally(() => setTimeout(() => FnBackupLoad(zfsBackup.kind), 1000));
}

function FnBackupStop(task) {
    FnBackupRun(["stop", task.id])
        .then(() => FnBackupAlert("info", "Stopping " + FnBackupKindName(task.type).toLowerCase(), task.name))
        .catch(error => FnBackupAlert("danger", FnBackupKindName(task.type) + " could not be stopped", error.message))
        .finally(() => setTimeout(() => FnBackupLoad(zfsBackup.kind), 1500));
}

//A new task that copies the data back: pulls what a push sent, pushes what a pull fetched.
//It never deletes, and runs only when started.
function FnBackupReverseTask(task) {
    let copy = JSON.parse(JSON.stringify(task));

    copy.id = "";
    copy.name = (task.direction === "push" ? "Restore of " : "Reverse of ") + task.name;
    copy.direction = (task.direction === "push" ? "pull" : "push");
    copy.snapshot = false;
    copy.schedule = { preset: "manual", calendar: "" };
    copy.enabled = true;

    if (copy.type === "cloud" && copy.cloud) {
        copy.cloud.mode = "copy";
    }
    if (copy.type === "rsync" && copy.rsync) {
        copy.rsync.options = Object.assign({}, copy.rsync.options, { delete: false });
    }

    return copy;
}

//#endregion

//#region Saving

function FnBackupConfigWrite(tasks) {
    let content = JSON.stringify({
        "#1": "COCKPIT ZFS MANAGER: RSYNC AND CLOUD SYNC TASKS",
        "#2": "WARNING: DO NOT EDIT, AUTO-GENERATED CONFIGURATION",
        version: 1,
        tasks: tasks
    }, null, 2) + "\n";

    return new Promise((resolve, reject) => {
        FnSpawn(["/bin/mkdir", "-p", "/etc/cockpit/zfs"], { superuser: "require" })
            .then(() => FnFileWrite(zfsBackup.configPath, content))
            .done(() => resolve())
            .fail((error) => reject(new Error((error && error.message) || String(error))));
    });
}

//Save one task (added or changed) or, with remove, delete it, then bring the systemd timers in line.
//If that fails the previous configuration is put back. secrets is an object of the task's secrets
//to set; fields left out are kept.
function FnBackupTaskSave(task, remove = false, secrets = null) {
    let previous = zfsBackup.tasks.slice();
    let tasks = previous.filter(t => t.id !== task.id);

    if (!remove) {
        let index = previous.findIndex(t => t.id === task.id);

        if (index >= 0) {
            tasks.splice(index, 0, task);
        } else {
            tasks.push(task);
        }
    }

    return FnBackupConfigWrite(tasks)
        .then(() => (secrets && Object.keys(secrets).length ? FnBackupRun(["task-secret", task.id], JSON.stringify(secrets)) : null))
        .then(() => FnBackupRun(["sync"]))
        .then(function () {
            zfsBackup.tasks = tasks;
        })
        .catch(function (error) {
            return FnBackupConfigWrite(previous)
                .then(() => FnBackupRun(["sync"]))
                .catch(() => { })
                .then(() => { throw error; });
        });
}

//#endregion

//#region Task dialog

function FnBackupModalsRegister() {
    $("#modals").append(`
        <div id="modal-backup-task" aria-hidden="true" class="modal fade" data-backdrop="static" role="dialog" tabindex="-1"></div>
        <div id="modal-backup-log" aria-hidden="true" class="modal fade" role="dialog" tabindex="-1"></div>
        <div id="modal-backup-delete" aria-hidden="true" class="modal fade" data-backdrop="static" role="dialog" tabindex="-1"></div>
        <div id="modal-backup-credential" aria-hidden="true" class="modal fade" data-backdrop="static" role="dialog" tabindex="-1"></div>
    `);
}

$(document).on("click", "#btn-rsync-create", function () {
    if (!$(this).hasClass("disabled")) {
        FnBackupTaskModalOpen("rsync", null);
    }
});

$(document).on("click", "#btn-cloudsync-create", function () {
    if (!$(this).hasClass("disabled")) {
        FnBackupTaskModalOpen("cloud", null);
    }
});

$(document).on("click", "#btn-rsync-sshkey", function () {
    FnReplicationSshKeyModalOpen();
});

function FnBackupDefaultTask(kind) {
    let task = {
        id: "",
        name: "",
        type: kind,
        enabled: true,
        direction: "push",
        path: "",
        snapshot: false,
        excludes: [],
        bwlimit: 0,
        schedule: { preset: "daily", calendar: "" }
    };

    if (kind === "cloud") {
        task.cloud = { credential: (zfsBackup.credentials[0] ? zfsBackup.credentials[0].id : ""), bucket: "", folder: "", mode: "sync", transfers: 4, fastList: false, storageClass: "", encryption: false, filenameEncryption: true, createEmptyDirs: true };
    } else {
        let options = {};

        zfsBackupRsyncOptions.forEach(o => options[o.key] = o.default);
        task.rsync = { mode: "ssh", host: "", port: 22, user: "root", remotePath: "", module: "", sudo: false, options: options };
    }

    return task;
}

//task: the task to edit, null to add one, or a prefilled task without an id (Restore)
function FnBackupTaskModalOpen(kind, task, extra = {}) {
    let adding = !task || !task.id;
    let defaults = FnBackupDefaultTask(kind);

    task = Object.assign({}, defaults, task || {});
    task.schedule = Object.assign({}, defaults.schedule, task.schedule || {});
    zfsBackup.editing = (adding ? null : task);

    let schedule = task.schedule;
    let scheduleOptions = Object.keys(zfsReplicationSchedules).map(key => `<option value="${key}"${schedule.preset === key ? " selected" : ""}>${zfsReplicationSchedules[key]}</option>`).join("");
    let title = (adding ? (extra.reverseOf ? (task.direction === "pull" ? "Restore: " : "Reverse Task: ") + FnEscapeHtml(extra.reverseOf.name) : "Add " + (kind === "cloud" ? "Cloud Sync Task" : "Rsync Task")) : "Edit " + (kind === "cloud" ? "Cloud Sync Task" : "Rsync Task"));
    let remote = (kind === "cloud" ? FnBackupCloudFields(task, extra) : FnBackupRsyncFields(task, extra));

    let content = `
        <div class="modal-dialog modal-lg">
            <div class="modal-content">
                <div class="modal-header">
                    <h4 class="modal-title">${title}</h4>
                </div>
                <div class="modal-body zfs-repl-modal">
                    ${extra.reverseOf ? `<div class="zfs-bk-note"><span class="fa fa-info-circle"></span> This task copies the data of <strong>${FnEscapeHtml(extra.reverseOf.name)}</strong> back the other way. It never deletes files and runs only when started. Choose an empty directory as the local path to restore without overwriting newer files.</div>` : ""}
                    <form class="ct-form" autocomplete="off">
                        ${FnReplicationField("input-backup-name", "Name", `<input id="input-backup-name" class="form-control" type="text" maxlength="100" value="${FnEscapeHtml(task.name)}">`)}

                        <div class="zfs-repl-heading">This System</div>
                        <label class="control-label" for="select-backup-direction">Direction</label>
                        <div>
                            <select id="select-backup-direction" class="form-control">
                                <option value="push"${task.direction !== "pull" ? " selected" : ""}>Push: copy from this system to ${kind === "cloud" ? "the cloud" : "the remote system"}</option>
                                <option value="pull"${task.direction === "pull" ? " selected" : ""}>Pull: copy from ${kind === "cloud" ? "the cloud" : "the remote system"} to this system</option>
                            </select>
                        </div>
                        ${FnReplicationField("input-backup-path", "Local Path", `<input id="input-backup-path" class="form-control" type="text" list="datalist-backup-path" placeholder="/tank/data" value="${FnEscapeHtml(task.path)}"><datalist id="datalist-backup-path"></datalist>`, "The directory to copy from (push) or into (pull). The suggestions are the mounted ZFS file systems.")}
                        <div class="zfs-bk-push${task.direction === "pull" ? " hidden" : ""}">
                            <label class="control-label"></label>
                            <div>${FnReplicationSwitch("switch-backup-snapshot", "Copy from a ZFS snapshot", task.snapshot, "Takes a snapshot of the file system at the start of each run and copies from it, so files changed while the run goes are copied as they were at the start. The snapshot is destroyed afterwards. File systems mounted inside the path are not included.")}</div>
                        </div>

                        ${remote}

                        <div class="zfs-repl-heading">Filters and Limits</div>
                        ${FnReplicationField("input-backup-excludes", "Exclude", `<textarea id="input-backup-excludes" class="form-control" rows="3" placeholder="*.tmp&#10;.cache/&#10;/scratch/">${FnEscapeHtml((task.excludes || []).join("\n"))}</textarea>`, "One pattern per line. A pattern with a leading / is matched from the top of the copied directory; a trailing / matches only directories; * and ? are wildcards.")}
                        ${FnReplicationField("input-backup-bwlimit", "Bandwidth Limit", `<input id="input-backup-bwlimit" class="form-control zfs-repl-number" type="number" min="0" value="${FnEscapeHtml(task.bwlimit || 0)}"> <span class="zfs-repl-muted">KiB/s (0 for no limit)</span>`)}

                        <div class="zfs-repl-heading">Schedule</div>
                        <label class="control-label" for="select-backup-schedule">Run</label>
                        <div>
                            <select id="select-backup-schedule" class="form-control">${scheduleOptions}</select>
                        </div>
                        <div class="zfs-bk-calendar${schedule.preset === "custom" ? "" : " hidden"}">
                            ${FnReplicationField("input-backup-calendar", "Calendar", `<input id="input-backup-calendar" class="form-control" type="text" placeholder="*-*-* 02:30:00" value="${FnEscapeHtml(schedule.calendar)}">`, "A systemd calendar expression, for example *-*-* 02:30:00 (every day at 02:30), Mon..Fri 22:00 or *:0/15 (every 15 minutes). See man systemd.time.")}
                        </div>
                        <div class="zfs-bk-calendar${schedule.preset === "custom" ? "" : " hidden"}">
                            <label class="control-label"></label>
                            <div><span id="text-backup-calendar-next" class="zfs-repl-muted"></span></div>
                        </div>
                        <label class="control-label"></label>
                        <div>${FnReplicationSwitch("switch-backup-enabled", "Enabled", task.enabled !== false, "A disabled task does not run on its schedule. It can still be run with Run Now.")}</div>
                    </form>
                    <div id="alert-backup-task" class="hidden"></div>
                </div>
                <div class="modal-footer">
                    <div></div>
                    <div id="spinner-backup-task" class="dialog-wait-ct pull-left hidden">
                        <div class="spinner spinner-sm"></div><span></span>
                    </div>
                    <div class="modal-ct-buttons">
                        <button class="btn btn-default cancel" data-dismiss="modal" tabindex="-1" type="button">Cancel</button>
                        <button id="btn-backup-task-apply" class="btn btn-primary apply" data-kind="${kind}" tabindex="-1" type="button">${adding ? "Add" : "Save"}</button>
                    </div>
                </div>
            </div>
        </div>
    `;

    $("#modal-backup-task").empty().append(content).modal("show");

    FnBackupMountpointsLoad().then(function () {
        let datalist = $("#datalist-backup-path").empty();

        zfsBackup.mountpoints.forEach(m => datalist.append($("<option>").attr("value", m)));
    });

    if (kind === "cloud") {
        FnBackupCloudProviderFields();
    } else {
        FnBackupRsyncOptionsSync();
    }

    if (schedule.preset === "custom") {
        FnBackupCalendarCheck();
    }
}

function FnBackupRsyncFields(task, extra) {
    let rsync = Object.assign({ mode: "ssh", host: "", port: 22, user: "root", remotePath: "", module: "", sudo: false }, task.rsync || {});
    let options = Object.assign({}, rsync.options || {});
    let ssh = (rsync.mode !== "module");
    let passwordSet = (task.id ? FnBackupSecret(task.id, "rsyncPassword") : false);
    let switches = zfsBackupRsyncOptions.map(o => `<div class="${o.notArchive ? "zfs-bk-notarchive" : ""}">${FnReplicationSwitch("switch-backup-rsync-" + o.key, o.label, (o.key in options ? !!options[o.key] : o.default), o.help || "")}</div>`).join("");

    return `
        <div class="zfs-repl-heading">Remote System</div>
        <label class="control-label" for="select-backup-rsync-mode">Connect</label>
        <div>
            <select id="select-backup-rsync-mode" class="form-control">
                <option value="ssh"${ssh ? " selected" : ""}>Over SSH (rsync on the remote system)</option>
                <option value="module"${ssh ? "" : " selected"}>To an rsync daemon module (rsync://)</option>
            </select>
        </div>
        ${FnReplicationField("input-backup-rsync-host", "Host", `<input id="input-backup-rsync-host" class="form-control" type="text" placeholder="nas.example.com" value="${FnEscapeHtml(rsync.host)}">`)}
        ${FnReplicationField("input-backup-rsync-port", "Port", `<input id="input-backup-rsync-port" class="form-control zfs-repl-number" type="number" min="1" max="65535" value="${FnEscapeHtml(rsync.port || (ssh ? 22 : 873))}">`)}
        ${FnReplicationField("input-backup-rsync-user", "User", `<input id="input-backup-rsync-user" class="form-control" type="text" value="${FnEscapeHtml(rsync.user)}"><span class="zfs-repl-muted zfs-bk-module${ssh ? " hidden" : ""}"> optional for a module</span>`, "Over SSH: the remote user, which signs in with the SSH key shown under SSH Key. For a module: the user of the module's auth users, if it has any.")}
        <div class="zfs-bk-ssh${ssh ? "" : " hidden"}">
            ${FnReplicationField("input-backup-rsync-path", "Remote Path", `<input id="input-backup-rsync-path" class="form-control" type="text" placeholder="/backups/data" value="${FnEscapeHtml(ssh ? rsync.remotePath : "")}">`, "The directory on the remote system. It must exist.")}
        </div>
        <div class="zfs-bk-ssh${ssh ? "" : " hidden"}">
            <label class="control-label"></label>
            <div>${FnReplicationSwitch("switch-backup-rsync-sudo", "Run rsync with sudo on the remote system", rsync.sudo, "For a remote user that may run rsync with sudo without a password, to read or write files it does not own.")}</div>
        </div>
        <div class="zfs-bk-module${ssh ? " hidden" : ""}">
            ${FnReplicationField("input-backup-rsync-module", "Module", `<input id="input-backup-rsync-module" class="form-control" type="text" list="datalist-backup-rsync-module" placeholder="backups" value="${FnEscapeHtml(rsync.module)}"><datalist id="datalist-backup-rsync-module"></datalist>`, "A module from the daemon's rsyncd.conf. Test Connection lists the modules.")}
        </div>
        <div class="zfs-bk-module${ssh ? " hidden" : ""}">
            ${FnReplicationField("input-backup-rsync-folder", "Folder", `<input id="input-backup-rsync-folder" class="form-control" type="text" placeholder="optional/folder" value="${FnEscapeHtml(ssh ? "" : rsync.remotePath)}">`, "An optional folder inside the module.")}
        </div>
        <div class="zfs-bk-module${ssh ? " hidden" : ""}">
            ${FnReplicationField("input-backup-rsync-password", "Password", `<input id="input-backup-rsync-password" class="form-control" type="password" autocomplete="new-password" placeholder="${passwordSet ? "Saved. Leave empty to keep it" : "Optional"}">`, "The module password from the daemon's secrets file. It is kept on this system readable only by root.")}
        </div>
        <label class="control-label"></label>
        <div class="zfs-repl-ssh-actions">
            <button id="btn-backup-rsync-test" class="btn btn-default" type="button">Test Connection</button>
            <button id="btn-backup-rsync-key" class="btn btn-link zfs-bk-ssh${ssh ? "" : " hidden"}" type="button">Show SSH Public Key</button>
            <span id="text-backup-rsync-test" class="zfs-repl-test-result"></span>
        </div>

        <div class="zfs-repl-heading">Rsync Options</div>
        <label class="control-label">Copy</label>
        <div>${switches}</div>
    `;
}

function FnBackupCloudFields(task, extra) {
    let cloud = Object.assign({ credential: "", bucket: "", folder: "", mode: "sync", transfers: 4, fastList: false, storageClass: "", encryption: false, filenameEncryption: true, createEmptyDirs: true }, task.cloud || {});
    let passwordSet = (task.id ? FnBackupSecret(task.id, "encryptionPassword") : false);
    let saltSet = (task.id ? FnBackupSecret(task.id, "encryptionSalt") : false);
    let credentialOptions = zfsBackup.credentials.map(c => `<option value="${FnEscapeHtml(c.id)}"${c.id === cloud.credential ? " selected" : ""}>${FnEscapeHtml(c.name)} (${FnEscapeHtml(zfsBackupProviders[c.provider] || c.provider)})</option>`).join("");
    let modeOptions = Object.keys(zfsBackupCloudModes).map(m => `<option value="${m}"${cloud.mode === m ? " selected" : ""}>${zfsBackupCloudModes[m]}</option>`).join("");

    if (cloud.credential && !zfsBackup.credentials.some(c => c.id === cloud.credential)) {
        credentialOptions = `<option value="${FnEscapeHtml(cloud.credential)}" selected>(missing credential)</option>` + credentialOptions;
    }

    return `
        <div class="zfs-repl-heading">Cloud</div>
        ${FnReplicationField("select-backup-cloud-credential", "Credential", (credentialOptions
        ? `<select id="select-backup-cloud-credential" class="form-control">${credentialOptions}</select>`
        : `<select id="select-backup-cloud-credential" class="form-control hidden"></select><div class="zfs-repl-state-failed">No cloud credentials yet. Add one under Cloud Credentials first.</div>`))}
        ${FnReplicationField("input-backup-cloud-bucket", "Bucket", `<input id="input-backup-cloud-bucket" class="form-control" type="text" list="datalist-backup-cloud-bucket" value="${FnEscapeHtml(cloud.bucket)}"><datalist id="datalist-backup-cloud-bucket"></datalist>
            <button id="btn-backup-cloud-buckets" class="btn btn-default zfs-bk-inline-button" type="button">List Buckets</button> <span id="text-backup-cloud-buckets" class="zfs-repl-test-result"></span>`, "The bucket (a container on Azure) must exist.")}
        ${FnReplicationField("input-backup-cloud-folder", "Folder", `<input id="input-backup-cloud-folder" class="form-control" type="text" placeholder="optional/folder" value="${FnEscapeHtml(cloud.folder)}">`, "An optional folder inside the bucket.")}
        <label class="control-label" for="select-backup-cloud-mode">Transfer Mode</label>
        <div>
            <select id="select-backup-cloud-mode" class="form-control">${modeOptions}</select>
            <div id="text-backup-cloud-mode" class="zfs-repl-muted"></div>
        </div>
        ${FnReplicationField("input-backup-cloud-transfers", "Transfers", `<input id="input-backup-cloud-transfers" class="form-control zfs-repl-number" type="number" min="1" max="64" value="${FnEscapeHtml(cloud.transfers)}"> <span class="zfs-repl-muted">files at a time</span>`)}
        <div class="zfs-bk-s3">
            ${FnReplicationField("input-backup-cloud-storageclass", "Storage Class", `<input id="input-backup-cloud-storageclass" class="form-control" type="text" list="datalist-backup-cloud-storageclass" placeholder="Default of the bucket" value="${FnEscapeHtml(cloud.storageClass)}">
                <datalist id="datalist-backup-cloud-storageclass"><option value="STANDARD"><option value="STANDARD_IA"><option value="ONEZONE_IA"><option value="INTELLIGENT_TIERING"><option value="GLACIER_IR"><option value="GLACIER"><option value="DEEP_ARCHIVE"></datalist>`, "Amazon S3 storage class for uploaded files. Files in GLACIER and DEEP_ARCHIVE must be restored before they can be pulled.")}
        </div>
        <label class="control-label">Options</label>
        <div>
            ${FnReplicationSwitch("switch-backup-cloud-fastlist", "Fast list", cloud.fastList, "List the bucket with fewer requests. Faster and cheaper for many files, but uses more memory.")}
            ${FnReplicationSwitch("switch-backup-cloud-emptydirs", "Copy empty directories", cloud.createEmptyDirs !== false)}
        </div>

        <div class="zfs-repl-heading">Encryption</div>
        <label class="control-label"></label>
        <div>${FnReplicationSwitch("switch-backup-cloud-encryption", "Encrypt files in the cloud", cloud.encryption, "Files are encrypted on this system before they are uploaded, with rclone crypt. Without the password they can not be read, also not by you: keep it somewhere safe.")}</div>
        <div class="zfs-bk-crypt${cloud.encryption ? "" : " hidden"}">
            <label class="control-label"></label>
            <div>${FnReplicationSwitch("switch-backup-cloud-filenames", "Encrypt file and directory names", cloud.filenameEncryption !== false)}</div>
        </div>
        <div class="zfs-bk-crypt${cloud.encryption ? "" : " hidden"}">
            ${FnReplicationField("input-backup-cloud-password", "Password", `<input id="input-backup-cloud-password" class="form-control" type="password" autocomplete="new-password" placeholder="${passwordSet ? "Saved. Leave empty to keep it" : ""}">`, "Pulling the files back needs the same password and salt.")}
        </div>
        <div class="zfs-bk-crypt${cloud.encryption ? "" : " hidden"}">
            ${FnReplicationField("input-backup-cloud-salt", "Salt", `<input id="input-backup-cloud-salt" class="form-control" type="password" autocomplete="new-password" placeholder="${saltSet ? "Saved. Leave empty to keep it" : "Optional, recommended"}">`, "A second password that makes the encryption stronger. Optional.")}
        </div>
    `;
}

$(document).on("change", "#select-backup-direction", function () {
    let push = $(this).val() === "push";

    $(".zfs-bk-push").toggleClass("hidden", !push);
    if (!push) {
        $("#switch-backup-snapshot input").prop("checked", false);
    }
    FnBackupCloudModeText();
});

$(document).on("change", "#select-backup-rsync-mode", function () {
    let ssh = $(this).val() === "ssh";
    let port = $("#input-backup-rsync-port");

    $(".zfs-bk-ssh").toggleClass("hidden", !ssh);
    $(".zfs-bk-module").toggleClass("hidden", ssh);

    if (port.val() === (ssh ? "873" : "22")) {
        port.val(ssh ? "22" : "873");
    }
});

$(document).on("change", "#switch-backup-rsync-archive input", FnBackupRsyncOptionsSync);

//In archive mode recursive, times and permissions are always on
function FnBackupRsyncOptionsSync() {
    let archive = $("#switch-backup-rsync-archive input").prop("checked");

    $(".zfs-bk-notarchive").toggleClass("hidden", !!archive);
}

$(document).on("change", "#switch-backup-cloud-encryption input", function () {
    $(".zfs-bk-crypt").toggleClass("hidden", !$(this).prop("checked"));
});

$(document).on("change", "#select-backup-cloud-credential", function () {
    $("#datalist-backup-cloud-bucket").empty();
    $("#text-backup-cloud-buckets").text("");
    FnBackupCloudProviderFields();
});

$(document).on("change", "#select-backup-cloud-mode", FnBackupCloudModeText);

function FnBackupCloudProviderFields() {
    let credential = zfsBackup.credentials.find(c => c.id === $("#select-backup-cloud-credential").val());

    $(".zfs-bk-s3").toggleClass("hidden", !credential || credential.provider !== "s3");
    FnBackupCloudModeText();
}

function FnBackupCloudModeText() {
    let mode = $("#select-backup-cloud-mode").val();
    let push = $("#select-backup-direction").val() === "push";
    let text = {
        sync: (push ? "Files in the bucket that are not in the local path are deleted from the bucket." : "Files in the local path that are not in the bucket are deleted from this system."),
        copy: "Nothing is deleted. Files deleted from the source stay in the destination.",
        move: (push ? "Each local file is deleted after it is uploaded." : "Each file is deleted from the bucket after it is downloaded.")
    }[mode] || "";

    $("#text-backup-cloud-mode").text(text);
}

$(document).on("click", "#btn-backup-cloud-buckets", function () {
    let button = $(this);
    let id = $("#select-backup-cloud-credential").val();
    let result = $("#text-backup-cloud-buckets");

    if (!id) {
        return;
    }

    button.prop("disabled", true);
    result.attr("class", "zfs-repl-test-result zfs-repl-muted").text("Connecting...");

    FnBackupRun(["credential-test"], JSON.stringify({ id: id }))
        .then(function (data) {
            let buckets = [];

            try {
                buckets = JSON.parse(data).buckets || [];
            } catch (error) { }

            let datalist = $("#datalist-backup-cloud-bucket").empty();

            buckets.forEach(b => datalist.append($("<option>").attr("value", b)));
            result.attr("class", "zfs-repl-test-result zfs-repl-state-success").text(buckets.length ? buckets.length + " found: " + buckets.slice(0, 8).join(", ") + (buckets.length > 8 ? ", ..." : "") : "Connected. No buckets are visible with this key; type the name.");
        })
        .catch(error => result.attr("class", "zfs-repl-test-result zfs-repl-state-failed").text("Failed: " + error.message))
        .finally(() => button.prop("disabled", false));
});

$(document).on("click", "#btn-backup-rsync-key", function () {
    FnReplicationSshKeyModalOpen();
});

$(document).on("click", "#btn-backup-rsync-test", function () {
    let button = $(this);
    let result = $("#text-backup-rsync-test");
    let mode = $("#select-backup-rsync-mode").val();
    let data = {
        mode: mode,
        host: $("#input-backup-rsync-host").val().trim(),
        port: Number($("#input-backup-rsync-port").val() || (mode === "ssh" ? 22 : 873)),
        user: $("#input-backup-rsync-user").val().trim()
    };

    if (!zfsReplicationHostRe.test(data.host) || data.host.startsWith("-") || !Number.isInteger(data.port) || (mode === "ssh" && !zfsReplicationUserRe.test(data.user))) {
        result.attr("class", "zfs-repl-test-result zfs-repl-state-failed").text("Enter a host, port" + (mode === "ssh" ? " and user" : "") + " first.");
        return;
    }

    if (mode === "ssh") {
        data.sudo = $("#switch-backup-rsync-sudo input").prop("checked");
        data.remotePath = $("#input-backup-rsync-path").val().trim();
    } else {
        data.module = $("#input-backup-rsync-module").val().trim();
        data.password = $("#input-backup-rsync-password").val();
        data.id = (zfsBackup.editing ? zfsBackup.editing.id : "");
    }

    button.prop("disabled", true);
    result.attr("class", "zfs-repl-test-result zfs-repl-muted").text("Connecting...");

    (mode === "ssh" ? FnReplicationRun(["keygen"]) : Promise.resolve())
        .then(() => FnBackupRun(["test-rsync"], JSON.stringify(data)))
        .then(function (output) {
            let answer = {};

            try {
                answer = JSON.parse(output);
            } catch (error) { }

            if (answer.modules) {
                let datalist = $("#datalist-backup-rsync-module").empty();

                answer.modules.forEach(m => datalist.append($("<option>").attr("value", m)));
            }

            result.attr("class", "zfs-repl-test-result zfs-repl-state-success").text(answer.message || "Connected.");
        })
        .catch(function (error) {
            let message = error.message;

            if (mode === "ssh" && /Permission denied/i.test(message)) {
                message += ". Add the SSH public key to the remote user's ~/.ssh/authorized_keys.";
            }

            result.attr("class", "zfs-repl-test-result zfs-repl-state-failed").text("Failed: " + message);
        })
        .finally(() => button.prop("disabled", false));
});

$(document).on("change", "#select-backup-schedule", function () {
    let custom = $(this).val() === "custom";

    $(".zfs-bk-calendar").toggleClass("hidden", !custom);

    if (custom) {
        $("#input-backup-calendar").focus();
        FnBackupCalendarCheck();
    }
});

let zfsBackupCalendarTimer = null;

$(document).on("input", "#input-backup-calendar", function () {
    clearTimeout(zfsBackupCalendarTimer);
    zfsBackupCalendarTimer = setTimeout(FnBackupCalendarCheck, 400);
});

function FnBackupCalendarCheck() {
    let expression = $("#input-backup-calendar").val().trim();
    let text = $("#text-backup-calendar-next");

    if (!expression) {
        text.text("");
        return Promise.resolve(false);
    }

    return FnBackupRun(["check-calendar", expression])
        .then(function (data) {
            if ($("#input-backup-calendar").val().trim() === expression) {
                FnReplicationFieldError("input-backup-calendar", "");
                text.text(data.trim() ? "Next run: " + data.trim() : "");
            }
            return true;
        })
        .catch(function (error) {
            if ($("#input-backup-calendar").val().trim() === expression) {
                text.text("");
                FnReplicationFieldError("input-backup-calendar", error.message);
            }
            return false;
        });
}

function FnBackupPathError(path, remote) {
    if (!path.startsWith("/")) {
        return "Enter a full path that begins with /.";
    }
    if (/[\u0000-\u001f\u007f]/.test(path)) {
        return "The path can not contain control characters.";
    }
    if (path.split("/").some(part => part === "..")) {
        return "The path can not contain \"..\".";
    }
    if (!remote && path.replace(/\/+$/, "") === "") {
        return "The local path can not be /.";
    }
    return "";
}

function FnBackupFolderError(folder) {
    if (!folder) {
        return "";
    }
    if (/[\u0000-\u001f\u007f]/.test(folder) || folder.split("/").some(part => part === ".." || part === ".")) {
        return "The folder can not contain control characters, \".\" or \"..\".";
    }
    return "";
}

//Read the dialog into a task and the secrets to set. Returns null and marks the fields when something is wrong.
function FnBackupTaskFromForm(kind) {
    let valid = true;
    let fail = function (id, message) {
        FnReplicationFieldError(id, message);
        valid = false;
    };
    let editing = zfsBackup.editing;
    let secrets = {};
    let task = {
        id: (editing ? editing.id : FnBackupNewId(zfsBackup.tasks)),
        name: $("#input-backup-name").val().trim(),
        type: kind,
        enabled: $("#switch-backup-enabled input").prop("checked"),
        direction: $("#select-backup-direction").val(),
        path: $("#input-backup-path").val().trim().replace(/(.)\/+$/, "$1"),
        snapshot: ($("#select-backup-direction").val() === "push" && $("#switch-backup-snapshot input").prop("checked")),
        excludes: $("#input-backup-excludes").val().split("\n").map(l => l.trim()).filter(l => l),
        bwlimit: Number($("#input-backup-bwlimit").val() || 0),
        schedule: { preset: $("#select-backup-schedule").val(), calendar: $("#input-backup-calendar").val().trim() }
    };

    $("#modal-backup-task .has-error").removeClass("has-error");
    $("#modal-backup-task .help-block").addClass("hidden").text("");

    if (!task.name) {
        fail("input-backup-name", "Name can not be empty.");
    } else if (zfsBackup.tasks.some(t => t.id !== task.id && String(t.name).toLowerCase() === task.name.toLowerCase())) {
        fail("input-backup-name", "Another task already has this name.");
    }

    let pathError = FnBackupPathError(task.path, false);

    if (pathError) {
        fail("input-backup-path", pathError);
    }

    if (task.excludes.some(p => /[\u0000-\u001f\u007f]/.test(p))) {
        fail("input-backup-excludes", "Patterns can not contain control characters.");
    }

    if (!Number.isInteger(task.bwlimit) || task.bwlimit < 0) {
        fail("input-backup-bwlimit", "Enter 0 or a whole number.");
    }

    if (task.schedule.preset === "custom" && !task.schedule.calendar) {
        fail("input-backup-calendar", "Enter a calendar expression.");
    }

    if (kind === "rsync") {
        let mode = $("#select-backup-rsync-mode").val();
        let options = {};

        zfsBackupRsyncOptions.forEach(o => options[o.key] = $("#switch-backup-rsync-" + o.key + " input").prop("checked"));

        task.rsync = {
            mode: mode,
            host: $("#input-backup-rsync-host").val().trim(),
            port: Number($("#input-backup-rsync-port").val() || (mode === "ssh" ? 22 : 873)),
            user: $("#input-backup-rsync-user").val().trim(),
            remotePath: (mode === "ssh" ? $("#input-backup-rsync-path").val().trim() : $("#input-backup-rsync-folder").val().trim().replace(/^\/+|\/+$/g, "")),
            module: (mode === "module" ? $("#input-backup-rsync-module").val().trim() : ""),
            sudo: (mode === "ssh" && $("#switch-backup-rsync-sudo input").prop("checked")),
            options: options
        };

        if (!zfsReplicationHostRe.test(task.rsync.host) || task.rsync.host.startsWith("-")) {
            fail("input-backup-rsync-host", "Enter a host name or IP address.");
        }
        if (!Number.isInteger(task.rsync.port) || task.rsync.port < 1 || task.rsync.port > 65535) {
            fail("input-backup-rsync-port", "Enter a port from 1 to 65535.");
        }
        if ((mode === "ssh" || task.rsync.user) && !zfsReplicationUserRe.test(task.rsync.user)) {
            fail("input-backup-rsync-user", "Enter a user name.");
        }

        if (mode === "ssh") {
            let remoteError = FnBackupPathError(task.rsync.remotePath, true);

            if (remoteError) {
                fail("input-backup-rsync-path", remoteError);
            }
        } else {
            if (!zfsBackupModuleRe.test(task.rsync.module)) {
                fail("input-backup-rsync-module", "Enter the module name.");
            }

            let folderError = FnBackupFolderError(task.rsync.remotePath);

            if (folderError) {
                fail("input-backup-rsync-folder", folderError);
            }

            if ($("#input-backup-rsync-password").val()) {
                secrets.rsyncPassword = $("#input-backup-rsync-password").val();
            }
        }
    } else {
        task.cloud = {
            credential: $("#select-backup-cloud-credential").val() || "",
            bucket: $("#input-backup-cloud-bucket").val().trim(),
            folder: $("#input-backup-cloud-folder").val().trim().replace(/^\/+|\/+$/g, ""),
            mode: $("#select-backup-cloud-mode").val(),
            transfers: Number($("#input-backup-cloud-transfers").val() || 4),
            fastList: $("#switch-backup-cloud-fastlist input").prop("checked"),
            storageClass: ($(".zfs-bk-s3").hasClass("hidden") ? "" : $("#input-backup-cloud-storageclass").val().trim()),
            encryption: $("#switch-backup-cloud-encryption input").prop("checked"),
            filenameEncryption: $("#switch-backup-cloud-filenames input").prop("checked"),
            createEmptyDirs: $("#switch-backup-cloud-emptydirs input").prop("checked")
        };

        if (!zfsBackup.credentials.some(c => c.id === task.cloud.credential)) {
            fail("select-backup-cloud-credential", "Choose a credential.");
        }
        if (!zfsBackupBucketRe.test(task.cloud.bucket)) {
            fail("input-backup-cloud-bucket", "Enter a bucket name: letters, numbers, period (.), hyphen (-) and underscore (_).");
        }

        let folderError = FnBackupFolderError(task.cloud.folder);

        if (folderError) {
            fail("input-backup-cloud-folder", folderError);
        }
        if (!Number.isInteger(task.cloud.transfers) || task.cloud.transfers < 1 || task.cloud.transfers > 64) {
            fail("input-backup-cloud-transfers", "Enter a number from 1 to 64.");
        }
        if (task.cloud.storageClass && !zfsBackupStorageClassRe.test(task.cloud.storageClass)) {
            fail("input-backup-cloud-storageclass", "Use the storage class name in capitals, such as STANDARD_IA.");
        }

        if (task.cloud.encryption) {
            let password = $("#input-backup-cloud-password").val();
            let salt = $("#input-backup-cloud-salt").val();

            if (password) {
                secrets.encryptionPassword = password;
            } else if (!editing || !FnBackupSecret(task.id, "encryptionPassword")) {
                fail("input-backup-cloud-password", "Enter the encryption password.");
            }
            if (salt) {
                secrets.encryptionSalt = salt;
            }
        }
    }

    if (!valid) {
        let first = $("#modal-backup-task .has-error").first();

        if (first.length) {
            first[0].scrollIntoView({ block: "center" });
        }
    }

    return (valid ? { task: task, secrets: secrets } : null);
}

$(document).on("click", "#btn-backup-task-apply", function () {
    let button = $(this);
    let kind = button.attr("data-kind");
    let form = FnBackupTaskFromForm(kind);

    if (!form) {
        return;
    }

    let adding = !zfsBackup.editing;

    button.prop("disabled", true);
    $("#spinner-backup-task").removeClass("hidden").find("span").text("Saving...");

    let check = (form.task.schedule.preset === "custom" ? FnBackupCalendarCheck() : Promise.resolve(true));

    check
        .then(function (ok) {
            if (!ok) {
                throw new Error("The schedule is not valid.");
            }
            return FnBackupTaskSave(form.task, false, form.secrets);
        })
        .then(function () {
            $("#modal-backup-task").modal("hide");
            FnBackupAlert("success", FnBackupKindName(kind) + (adding ? " added" : " saved"), form.task.name);
            FnBackupLoad(kind);
        })
        .catch(function (error) {
            $("#alert-backup-task").removeClass("hidden").html(FnDisplayInlineAlert({ status: "danger", title: FnBackupKindName(kind) + " could not be saved", description: error.message }, { name: "backup-task", id: null, hidden: false }));
        })
        .finally(function () {
            button.prop("disabled", false);
            $("#spinner-backup-task").addClass("hidden");
        });
});

//#endregion

//#region Log and delete

function FnBackupLogModalOpen(task) {
    let status = zfsBackup.status[task.id] || {};
    let history = (status.history || []).map(h => `
        <tr>
            <td>${FnEscapeHtml(FnReplicationDate(h.started))}</td>
            <td>${FnBackupStateLabel({ state: h.state, message: h.message, dryRun: h.dryRun })}</td>
            <td>${FnEscapeHtml(FnReplicationBytes(h.bytes))}</td>
            <td class="zfs-repl-message">${FnEscapeHtml(h.message)}</td>
        </tr>
    `).join("");

    $("#modal-backup-log").empty().append(`
        <div class="modal-dialog modal-lg">
            <div class="modal-content">
                <div class="modal-header">
                    <h4 class="modal-title">${FnEscapeHtml(FnBackupKindName(task.type))} Log: ${FnEscapeHtml(task.name)}</h4>
                </div>
                <div class="modal-body">
                    <div class="zfs-repl-heading">Last Run</div>
                    <pre id="pre-backup-log" class="zfs-repl-log">Loading...</pre>
                    <div class="zfs-repl-heading">History</div>
                    ${history ? `
                        <table class="table zfs-repl-history">
                            <thead><tr><th>Started</th><th>State</th><th>Copied</th><th>Message</th></tr></thead>
                            <tbody>${history}</tbody>
                        </table>` : `<div class="zfs-repl-muted">This task has not run yet.</div>`}
                </div>
                <div class="modal-footer">
                    <div></div>
                    <div class="modal-ct-buttons">
                        <button id="btn-backup-log-refresh" class="btn btn-default" data-task-id="${FnEscapeHtml(task.id)}" type="button">Refresh</button>
                        <button class="btn btn-default" data-dismiss="modal" type="button">Close</button>
                    </div>
                </div>
            </div>
        </div>
    `).modal("show");

    FnBackupLogLoad(task);
}

function FnBackupLogLoad(task) {
    FnBackupRun(["log", task.id])
        .then(data => $("#pre-backup-log").text(data || "The log is empty."))
        .catch(error => $("#pre-backup-log").text("The log could not be read: " + error.message));
}

$(document).on("click", "#btn-backup-log-refresh", function () {
    let task = zfsBackup.tasks.find(t => t.id === $(this).attr("data-task-id"));

    if (task) {
        FnBackupLogLoad(task);
    }
});

function FnBackupDeleteModalOpen(task) {
    $("#modal-backup-delete").empty().append(`
        <div class="modal-dialog">
            <div class="modal-content">
                <div class="modal-header">
                    <h4 class="modal-title">Delete ${FnEscapeHtml(FnBackupKindName(task.type).replace(/\b\w/g, c => c.toUpperCase()))}</h4>
                </div>
                <div class="modal-body">
                    <div class="modal-ct-bodytext-1">Delete the ${FnEscapeHtml(FnBackupKindName(task.type).toLowerCase())} <strong>${FnEscapeHtml(task.name)}</strong>?</div>
                    <div class="zfs-repl-muted">Its schedule and saved passwords are removed. Files it already copied are kept on both sides.</div>
                </div>
                <div class="modal-footer">
                    <div></div>
                    <div id="spinner-backup-delete" class="dialog-wait-ct pull-left hidden">
                        <div class="spinner spinner-sm"></div><span>Deleting...</span>
                    </div>
                    <div class="modal-ct-buttons">
                        <button class="btn btn-default cancel" data-dismiss="modal" type="button">Cancel</button>
                        <button id="btn-backup-delete-apply" class="btn btn-danger apply" data-task-id="${FnEscapeHtml(task.id)}" type="button">Delete</button>
                    </div>
                </div>
            </div>
        </div>
    `).modal("show");
}

$(document).on("click", "#btn-backup-delete-apply", function () {
    let button = $(this);
    let task = zfsBackup.tasks.find(t => t.id === button.attr("data-task-id"));

    if (!task) {
        return;
    }

    button.prop("disabled", true);
    $("#spinner-backup-delete").removeClass("hidden");

    FnBackupTaskSave(task, true)
        .then(() => FnBackupAlert("success", FnBackupKindName(task.type) + " deleted", task.name))
        .catch(error => FnBackupAlert("danger", FnBackupKindName(task.type) + " could not be deleted", error.message))
        .finally(function () {
            $("#modal-backup-delete").modal("hide");
            FnBackupLoad(zfsBackup.kind);
        });
});

//#endregion

//#region Cloud credentials

//The task list needs the credential names; the secret status says which task passwords are saved
function FnBackupCredentialsGet() {
    if (!zfsmanager.user.admin) {
        return Promise.resolve();
    }

    return Promise.all([
        FnBackupRun(["credentials"]).then(function (data) {
            let answer = JSON.parse(data);

            zfsBackup.credentials = answer.credentials || [];
            zfsBackup.s3providers = answer.s3providers || {};
            zfsBackup.credentialsLoaded = true;
        }),
        FnBackupRun(["task-secret-status"]).then(function (data) {
            zfsBackup.secretStatus = JSON.parse(data) || {};
        })
    ]).catch(function (error) {
        console.warn("Backup, Credentials: Failed, Message: " + error.message);
    });
}

function FnBackupCredentialsLoad() {
    if (!zfsBackup.ready) {
        return Promise.resolve();
    }

    $("#spinner-credentials").removeClass("hidden");

    //The Used By column needs the tasks, which may not be loaded yet
    return FnFileRead(zfsBackup.configPath)
        .then(function (content) {
            try {
                let config = (content ? JSON.parse(content) : {});

                zfsBackup.tasks = (Array.isArray(config.tasks) ? config.tasks.filter(t => t && typeof t === "object") : []);
                zfsBackup.loaded = true;
            } catch (error) { }

            return FnBackupCredentialsGet();
        })
        .catch(error => FnBackupAlert("danger", "Cloud credentials could not be loaded", (error && error.message) || String(error)))
        .finally(function () {
            $("#spinner-credentials").addClass("hidden");
            FnBackupCredentialsRender();
        });
}

function FnBackupCredentialDetails(credential) {
    if (credential.provider === "s3") {
        let provider = zfsBackup.s3providers[credential.s3provider] || credential.s3provider;

        return provider + (credential.endpoint ? ", " + credential.endpoint : "") + (credential.region ? ", " + credential.region : "");
    }

    return (credential.provider === "b2" ? "Key ID " : "Account ") + credential.account;
}

function FnBackupCredentialsRender() {
    let tbody = $("#tbody-credentials");
    let admin = zfsmanager.user.admin;

    tbody.empty();

    if (!admin) {
        tbody.append(`<tr class="zfs-repl-empty"><td colspan="5"><div>Administrative access is needed to see the cloud credentials.</div></td></tr>`);
        return;
    }

    if (!zfsBackup.credentialsLoaded) {
        return;
    }

    if (zfsBackup.credentials.length === 0) {
        tbody.append(`
            <tr class="zfs-repl-empty"><td colspan="5">
                <div class="zfs-repl-empty-title">No cloud credentials</div>
                <div>A credential holds the keys of a cloud storage account. Cloud sync tasks use it to reach their bucket. The keys are kept on this system readable only by root, and are never shown again.</div>
            </td></tr>
        `);
        return;
    }

    zfsBackup.credentials.forEach(function (credential) {
        let id = FnEscapeHtml(credential.id);
        let used = credential.usedBy || [];

        tbody.append(`
            <tr data-credential-id="${id}">
                <td><span class="table-ct-head">Name:</span><strong>${FnEscapeHtml(credential.name)}</strong></td>
                <td><span class="table-ct-head">Provider:</span>${FnEscapeHtml(zfsBackupProviders[credential.provider] || credential.provider)}</td>
                <td><span class="table-ct-head">Details:</span><span class="zfs-bk-remote">${FnEscapeHtml(FnBackupCredentialDetails(credential))}</span></td>
                <td><span class="table-ct-head">Used By:</span>${used.length ? FnEscapeHtml(used.join(", ")) : `<span class="zfs-repl-muted">No tasks</span>`}</td>
                <td class="listing-ct-actionsmenu">
                    <div class="dropdown dropdown-kebab-pf">
                        <button id="btn-credential-dropdown-${id}" aria-expanded="false" aria-haspopup="true" class="btn btn-default dropdown-toggle" data-toggle="dropdown" tabIndex="-1" type="button">
                            <span class="fa fa-ellipsis-v"></span>
                        </button>
                        <ul class="dropdown-menu dropdown-menu-right" aria-labelledby="btn-credential-dropdown-${id}">
                            <li><a class="zfs-bk-credential-action" data-action="verify" data-credential-id="${id}" tabindex="-1">Verify</a></li>
                            <li><a class="zfs-bk-credential-action" data-action="edit" data-credential-id="${id}" tabindex="-1">Edit</a></li>
                            <li class="divider" role="separator"></li>
                            <li><a class="zfs-bk-credential-action${used.length ? " disabled" : ""}" data-action="delete" data-credential-id="${id}" tabindex="-1"${used.length ? ` title="Used by a task"` : ""}>Delete</a></li>
                        </ul>
                    </div>
                </td>
            </tr>
        `);
    });
}

$(document).on("click", "#btn-credentials-refresh", function () {
    FnBackupCredentialsLoad();
});

$(document).on("click", "#btn-credentials-create", function () {
    if (!$(this).hasClass("disabled")) {
        FnBackupCredentialModalOpen(null);
    }
});

$(document).on("click", ".zfs-bk-credential-action", function (event) {
    event.preventDefault();

    if ($(this).hasClass("disabled")) {
        return;
    }

    let credential = zfsBackup.credentials.find(c => c.id === $(this).attr("data-credential-id"));

    if (!credential) {
        return;
    }

    switch ($(this).attr("data-action")) {
        case "verify":
            FnBackupRun(["credential-test"], JSON.stringify({ id: credential.id }))
                .then(function (data) {
                    let buckets = [];

                    try {
                        buckets = JSON.parse(data).buckets || [];
                    } catch (error) { }

                    FnBackupAlert("success", "Credential works", credential.name + (buckets.length ? ": " + buckets.length + " bucket" + (buckets.length === 1 ? "" : "s") + " visible" : ""));
                })
                .catch(error => FnBackupAlert("danger", "Credential does not work: " + credential.name, error.message));
            break;
        case "edit":
            FnBackupCredentialModalOpen(credential);
            break;
        case "delete":
            FnBackupCredentialDeleteModalOpen(credential);
            break;
    }
});

function FnBackupCredentialModalOpen(credential) {
    let adding = !credential;
    let s3providers = (Object.keys(zfsBackup.s3providers).length ? zfsBackup.s3providers : { AWS: "Amazon S3", Other: "Other S3-compatible" });

    credential = Object.assign({ id: "", name: "", provider: "s3", s3provider: "AWS", accessKeyId: "", region: "", endpoint: "", account: "" }, credential || {});
    zfsBackup.editingCredential = (adding ? null : credential);

    let providerOptions = Object.keys(zfsBackupProviders).map(p => `<option value="${p}"${credential.provider === p ? " selected" : ""}>${zfsBackupProviders[p]}</option>`).join("");
    let s3Options = Object.keys(s3providers).map(p => `<option value="${FnEscapeHtml(p)}"${credential.s3provider === p ? " selected" : ""}>${FnEscapeHtml(s3providers[p])}</option>`).join("");
    let secretSet = !adding && (credential.secretAccessKeySet || credential.keySet);
    let keep = (secretSet ? "Saved. Leave empty to keep it" : "");

    $("#modal-backup-credential").empty().append(`
        <div class="modal-dialog">
            <div class="modal-content">
                <div class="modal-header">
                    <h4 class="modal-title">${adding ? "Add Cloud Credential" : "Edit Cloud Credential"}</h4>
                </div>
                <div class="modal-body zfs-repl-modal">
                    <form class="ct-form" autocomplete="off">
                        ${FnReplicationField("input-credential-name", "Name", `<input id="input-credential-name" class="form-control" type="text" maxlength="100" value="${FnEscapeHtml(credential.name)}">`)}
                        <label class="control-label" for="select-credential-provider">Provider</label>
                        <div><select id="select-credential-provider" class="form-control"${adding ? "" : " disabled"}>${providerOptions}</select></div>

                        <div class="zfs-bk-cred-s3">
                            <label class="control-label" for="select-credential-s3provider">Service</label>
                        </div>
                        <div class="zfs-bk-cred-s3"><select id="select-credential-s3provider" class="form-control">${s3Options}</select></div>
                        <div class="zfs-bk-cred-s3">
                            ${FnReplicationField("input-credential-accesskey", "Access Key ID", `<input id="input-credential-accesskey" class="form-control" type="text" value="${FnEscapeHtml(credential.accessKeyId)}">`)}
                        </div>
                        <div class="zfs-bk-cred-s3">
                            ${FnReplicationField("input-credential-secretkey", "Secret Access Key", `<input id="input-credential-secretkey" class="form-control" type="password" autocomplete="new-password" placeholder="${keep}">`)}
                        </div>
                        <div class="zfs-bk-cred-s3">
                            ${FnReplicationField("input-credential-endpoint", "Endpoint", `<input id="input-credential-endpoint" class="form-control" type="text" value="${FnEscapeHtml(credential.endpoint)}">`, "The address of the S3 service. Not needed for Amazon S3.")}
                        </div>
                        <div class="zfs-bk-cred-s3">
                            ${FnReplicationField("input-credential-region", "Region", `<input id="input-credential-region" class="form-control" type="text" placeholder="us-east-1" value="${FnEscapeHtml(credential.region)}">`, "Optional for most services. Cloudflare R2 uses auto.")}
                        </div>

                        <div class="zfs-bk-cred-account">
                            ${FnReplicationField("input-credential-account", `<span id="label-credential-account">Account</span>`, `<input id="input-credential-account" class="form-control" type="text" value="${FnEscapeHtml(credential.account)}">`)}
                        </div>
                        <div class="zfs-bk-cred-account">
                            ${FnReplicationField("input-credential-key", `<span id="label-credential-key">Key</span>`, `<input id="input-credential-key" class="form-control" type="password" autocomplete="new-password" placeholder="${keep}">`)}
                        </div>

                        <label class="control-label"></label>
                        <div class="zfs-repl-ssh-actions">
                            <button id="btn-credential-verify" class="btn btn-default" type="button">Verify Credential</button>
                            <span id="text-credential-verify" class="zfs-repl-test-result"></span>
                        </div>
                    </form>
                    <div id="alert-backup-credential" class="hidden"></div>
                </div>
                <div class="modal-footer">
                    <div></div>
                    <div id="spinner-backup-credential" class="dialog-wait-ct pull-left hidden">
                        <div class="spinner spinner-sm"></div><span>Saving...</span>
                    </div>
                    <div class="modal-ct-buttons">
                        <button class="btn btn-default cancel" data-dismiss="modal" tabindex="-1" type="button">Cancel</button>
                        <button id="btn-credential-apply" class="btn btn-primary apply" tabindex="-1" type="button">${adding ? "Add" : "Save"}</button>
                    </div>
                </div>
            </div>
        </div>
    `).modal("show");

    FnBackupCredentialProviderFields();
}

$(document).on("change", "#select-credential-provider, #select-credential-s3provider", FnBackupCredentialProviderFields);

function FnBackupCredentialProviderFields() {
    let provider = $("#select-credential-provider").val();
    let s3provider = $("#select-credential-s3provider").val();

    $(".zfs-bk-cred-s3").toggleClass("hidden", provider !== "s3");
    $(".zfs-bk-cred-account").toggleClass("hidden", provider === "s3");
    $("#label-credential-account").text(provider === "b2" ? "Application Key ID" : "Storage Account");
    $("#label-credential-key").text(provider === "b2" ? "Application Key" : "Access Key");
    $("#input-credential-endpoint").attr("placeholder", zfsBackupEndpointHints[s3provider] || "");
}

function FnBackupCredentialFromForm(forTest) {
    let valid = true;
    let fail = function (id, message) {
        FnReplicationFieldError(id, message);
        valid = false;
    };
    let editing = zfsBackup.editingCredential;
    let provider = $("#select-credential-provider").val();
    let credential = {
        id: (editing ? editing.id : FnBackupNewId(zfsBackup.credentials)),
        name: $("#input-credential-name").val().trim(),
        provider: provider
    };

    $("#modal-backup-credential .has-error").removeClass("has-error");
    $("#modal-backup-credential .help-block").addClass("hidden").text("");

    if (!credential.name && !forTest) {
        fail("input-credential-name", "Name can not be empty.");
    } else if (zfsBackup.credentials.some(c => c.id !== credential.id && String(c.name).toLowerCase() === credential.name.toLowerCase())) {
        fail("input-credential-name", "Another credential already has this name.");
    }

    if (provider === "s3") {
        Object.assign(credential, {
            s3provider: $("#select-credential-s3provider").val(),
            accessKeyId: $("#input-credential-accesskey").val().trim(),
            secretAccessKey: $("#input-credential-secretkey").val().trim(),
            endpoint: $("#input-credential-endpoint").val().trim(),
            region: $("#input-credential-region").val().trim()
        });

        if (!credential.accessKeyId) {
            fail("input-credential-accesskey", "Enter the access key ID.");
        }
        if (!credential.secretAccessKey && !(editing && editing.secretAccessKeySet)) {
            fail("input-credential-secretkey", "Enter the secret access key.");
        }
        if (credential.endpoint && !zfsBackupEndpointRe.test(credential.endpoint)) {
            fail("input-credential-endpoint", "Enter a host name or URL, such as https://s3.example.com.");
        } else if (!credential.endpoint && credential.s3provider !== "AWS") {
            fail("input-credential-endpoint", "Enter the endpoint of the service.");
        }
        if (!/^[A-Za-z0-9._-]{0,64}$/.test(credential.region)) {
            fail("input-credential-region", "Use letters, numbers, period (.), hyphen (-) and underscore (_).");
        }
    } else {
        Object.assign(credential, {
            account: $("#input-credential-account").val().trim(),
            key: $("#input-credential-key").val().trim()
        });

        if (!zfsBackupAccountRe.test(credential.account)) {
            fail("input-credential-account", "Enter the " + $("#label-credential-account").text().toLowerCase() + ".");
        }
        if (!credential.key && !(editing && editing.keySet)) {
            fail("input-credential-key", "Enter the " + $("#label-credential-key").text().toLowerCase() + ".");
        }
    }

    return (valid ? credential : null);
}

$(document).on("click", "#btn-credential-verify", function () {
    let button = $(this);
    let result = $("#text-credential-verify");
    let credential = FnBackupCredentialFromForm(true);

    if (!credential) {
        return;
    }

    button.prop("disabled", true);
    result.attr("class", "zfs-repl-test-result zfs-repl-muted").text("Connecting...");

    FnBackupRun(["credential-test"], JSON.stringify(credential))
        .then(function (data) {
            let buckets = [];

            try {
                buckets = JSON.parse(data).buckets || [];
            } catch (error) { }

            result.attr("class", "zfs-repl-test-result zfs-repl-state-success").text("Works. " + (buckets.length ? "Buckets: " + buckets.slice(0, 8).join(", ") + (buckets.length > 8 ? ", ..." : "") : "No buckets are visible with this key."));
        })
        .catch(error => result.attr("class", "zfs-repl-test-result zfs-repl-state-failed").text("Failed: " + error.message))
        .finally(() => button.prop("disabled", false));
});

$(document).on("click", "#btn-credential-apply", function () {
    let button = $(this);
    let credential = FnBackupCredentialFromForm(false);
    let adding = !zfsBackup.editingCredential;

    if (!credential) {
        return;
    }

    button.prop("disabled", true);
    $("#spinner-backup-credential").removeClass("hidden");

    FnBackupRun(["credential-save"], JSON.stringify(credential))
        .then(function () {
            $("#modal-backup-credential").modal("hide");
            FnBackupAlert("success", "Cloud credential " + (adding ? "added" : "saved"), credential.name);
            FnBackupCredentialsLoad();
        })
        .catch(function (error) {
            $("#alert-backup-credential").removeClass("hidden").html(FnDisplayInlineAlert({ status: "danger", title: "Cloud credential could not be saved", description: error.message }, { name: "backup-credential", id: null, hidden: false }));
        })
        .finally(function () {
            button.prop("disabled", false);
            $("#spinner-backup-credential").addClass("hidden");
        });
});

function FnBackupCredentialDeleteModalOpen(credential) {
    $("#modal-backup-delete").empty().append(`
        <div class="modal-dialog">
            <div class="modal-content">
                <div class="modal-header">
                    <h4 class="modal-title">Delete Cloud Credential</h4>
                </div>
                <div class="modal-body">
                    <div class="modal-ct-bodytext-1">Delete the cloud credential <strong>${FnEscapeHtml(credential.name)}</strong>?</div>
                    <div class="zfs-repl-muted">Its keys are removed from this system. Nothing changes in the cloud account.</div>
                </div>
                <div class="modal-footer">
                    <div></div>
                    <div id="spinner-backup-delete" class="dialog-wait-ct pull-left hidden">
                        <div class="spinner spinner-sm"></div><span>Deleting...</span>
                    </div>
                    <div class="modal-ct-buttons">
                        <button class="btn btn-default cancel" data-dismiss="modal" type="button">Cancel</button>
                        <button id="btn-credential-delete-apply" class="btn btn-danger apply" data-credential-id="${FnEscapeHtml(credential.id)}" type="button">Delete</button>
                    </div>
                </div>
            </div>
        </div>
    `).modal("show");
}

$(document).on("click", "#btn-credential-delete-apply", function () {
    let button = $(this);
    let credential = zfsBackup.credentials.find(c => c.id === button.attr("data-credential-id"));

    if (!credential) {
        return;
    }

    button.prop("disabled", true);
    $("#spinner-backup-delete").removeClass("hidden");

    FnBackupRun(["credential-delete", credential.id])
        .then(() => FnBackupAlert("success", "Cloud credential deleted", credential.name))
        .catch(error => FnBackupAlert("danger", "Cloud credential could not be deleted", error.message))
        .finally(function () {
            $("#modal-backup-delete").modal("hide");
            FnBackupCredentialsLoad();
        });
});

//#endregion
