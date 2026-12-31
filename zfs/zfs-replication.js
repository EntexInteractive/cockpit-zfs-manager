/*
 * This file is part of Cockpit ZFS Manager.
 *
 * Cockpit ZFS Manager is free software; you can redistribute it and/or modify it
 * under the terms of the GNU Lesser General Public License as published by the
 * Free Software Foundation; either version 3 of the License, or (at your option)
 * any later version.
 *
 * Page sections (Storage Pools / Replication) and the Replication section: tasks that snapshot
 * datasets on a schedule and send them with zfs send / zfs receive to another pool on this
 * system or to a remote system over SSH. Tasks are stored in /etc/cockpit/zfs/replication.json
 * and run by replication/zfs-replicate.py from systemd timers.
 */

"use strict";

const zfsReplication = {
    configPath: "/etc/cockpit/zfs/replication.json",
    tasks: [],
    status: {},
    loaded: false,
    ready: false,
    pollTimer: null,
    editing: null,         //Task being edited, null when adding
    datasets: [],
    publicKey: ""
};

const zfsReplicationDatasetRe = /^[A-Za-z0-9][A-Za-z0-9_.:/ -]*$/;
const zfsReplicationPrefixRe = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
const zfsReplicationHostRe = /^[A-Za-z0-9._:\[\]-]+$/;
const zfsReplicationUserRe = /^[A-Za-z_][A-Za-z0-9._-]*$/;

const zfsReplicationSchedules = {
    manual: "Manual only",
    hourly: "Hourly",
    daily: "Daily at midnight",
    weekly: "Weekly on Sunday",
    monthly: "Monthly on the 1st",
    custom: "Custom"
};

//#region Sections

const zfsSections = ["storagepools", "replication", "alerts"];

function FnSectionShow(section) {
    if (!zfsSections.includes(section)) {
        section = "storagepools";
    }

    $(".zfs-nav-link").each(function () {
        let active = $(this).attr("data-section") === section;

        $(this).toggleClass("active", active).attr("aria-selected", active ? "true" : "false");
    });
    zfsSections.forEach(name => $("#section-" + name).toggleClass("hidden", name !== section));

    if (section === "replication") {
        FnReplicationLoad();
    } else {
        FnReplicationPollStop();
    }

    if (section === "alerts" && typeof FnAlertsLoad === "function") {
        FnAlertsLoad();
    }
}

function FnSectionFromLocation() {
    return (zfsSections.includes(cockpit.location.path[0]) ? cockpit.location.path[0] : "storagepools");
}

$(document).on("click", ".zfs-nav-link", function (event) {
    event.preventDefault();

    let section = $(this).attr("data-section");

    cockpit.location.go(section === "storagepools" ? [] : [section]);
});

$(document).ready(function () {
    $(cockpit).on("locationchanged", function () {
        FnSectionShow(FnSectionFromLocation());
    });

    FnReplicationModalsRegister();
    FnSectionShow(FnSectionFromLocation());
});

//Called from FnFirstSteps once the requirements are met and the configuration is loaded
function FnSectionsInitialize() {
    zfsReplication.ready = true;

    $(zfsmanager.cockpit.permission).on("changed", function () {
        $(".zfs-section-privileged").toggleClass("disabled", !zfsmanager.user.admin).prop("disabled", !zfsmanager.user.admin);

        if (!$("#section-replication").hasClass("hidden")) {
            FnReplicationRender();
        }
    });

    FnSectionShow(FnSectionFromLocation());
}

//#endregion

//#region Helpers

//Path of this package: it can be installed under /usr/share, /usr/local/share or a user's ~/.local/share
let zfsPackagePath = null;

function FnPackagePathGet() {
    if (!zfsPackagePath) {
        zfsPackagePath = new Promise(resolve => {
            cockpit.spawn(["cockpit-bridge", "--packages"], { err: "ignore" })
                .done(function (data) {
                    let line = (data || "").split("\n").map(l => l.trim()).find(l => /\/cockpit\/zfs\/?$/.test(l));

                    resolve(line ? line.split(/\s+/).pop().replace(/\/$/, "") : "/usr/share/cockpit/zfs");
                })
                .fail(() => resolve("/usr/share/cockpit/zfs"));
        });
    }

    return zfsPackagePath;
}

//Run one of the package's Python helpers as root. Resolves with its output, rejects with its error text.
function FnPackageScriptRun(script, args, input) {
    return FnPackagePathGet().then(path => new Promise((resolve, reject) => {
        let process = cockpit.spawn(["python3", path + "/" + script].concat(args), { superuser: "require", err: "message" });

        if (input !== undefined) {
            process.input(input);
        }

        process
            .done(data => resolve(data || ""))
            .fail((error, data) => reject(new Error((error && error.message ? error.message : String(error)) || data || "Command failed")));
    }));
}

function FnReplicationRun(args) {
    return FnPackageScriptRun("replication/zfs-replicate.py", args);
}

function FnReplicationNewId() {
    let id = "";
    let bytes = new Uint8Array(8);

    window.crypto.getRandomValues(bytes);
    bytes.forEach(b => id += "0123456789abcdefghijklmnopqrstuv"[b % 32]);

    return (zfsReplication.tasks.some(t => t.id === id) ? FnReplicationNewId() : id);
}

function FnReplicationDate(value) {
    if (!value) {
        return "";
    }

    let date = new Date(value);

    return (isNaN(date) ? String(value) : date.toLocaleString(zfsmanager.cockpit.datelocale, { dateStyle: "medium", timeStyle: "short" }));
}

function FnReplicationBytes(value) {
    return FnFormatBytes({ base2: true, decimals: 2, value: value || 0 });
}

function FnReplicationDestinationText(task) {
    if (task.transport === "ssh") {
        return task.ssh.user + "@" + task.ssh.host + (task.ssh.port && task.ssh.port !== 22 ? ":" + task.ssh.port : "") + " \u2192 " + task.target;
    }

    return task.target;
}

function FnReplicationScheduleText(task) {
    let preset = (task.schedule && task.schedule.preset) || "manual";

    return (preset === "custom" ? task.schedule.calendar : zfsReplicationSchedules[preset] || preset);
}

//Where each source dataset is received: one source is received as the destination, several inside it
function FnReplicationTargets(sources, target) {
    return sources.map(source => (sources.length === 1 ? target : target + "/" + source.split("/").pop()));
}

//#endregion

//#region Load and list tasks

function FnReplicationLoad() {
    if (!zfsReplication.ready) {
        return Promise.resolve();
    }

    $("#spinner-replication").removeClass("hidden");

    return FnFileRead(zfsReplication.configPath)
        .then(function (content) {
            let config = {};

            try {
                config = (content ? JSON.parse(content) : {});
            } catch (error) {
                FnDisplayAlert({ status: "danger", title: "Replication tasks could not be read", description: zfsReplication.configPath + " is not valid JSON", breakword: true }, { name: "replication", id: null, timeout: 6 });
            }

            zfsReplication.tasks = (Array.isArray(config.tasks) ? config.tasks : []);
            zfsReplication.loaded = true;

            return FnReplicationStatusGet();
        })
        .catch(function (error) {
            zfsReplication.tasks = [];
            FnDisplayAlert({ status: "danger", title: "Replication tasks could not be loaded", description: (error && error.message) || String(error), breakword: true }, { name: "replication", id: null, timeout: 6 });
        })
        .finally(function () {
            $("#spinner-replication").addClass("hidden");
            FnReplicationRender();
        });
}

function FnReplicationStatusGet() {
    if (zfsReplication.tasks.length === 0) {
        zfsReplication.status = {};
        return Promise.resolve();
    }

    return FnReplicationRun(["status"])
        .then(function (data) {
            try {
                zfsReplication.status = JSON.parse(data);
            } catch (error) {
                zfsReplication.status = {};
            }
        })
        .catch(function (error) {
            console.warn("Replication, Status: Failed, Message: " + error.message);
        })
        .finally(function () {
            FnReplicationPollSchedule();
        });
}

//Refresh often while a task runs, otherwise now and then so Next Run and Last Run stay current
function FnReplicationPollSchedule() {
    FnReplicationPollStop();

    if ($("#section-replication").hasClass("hidden")) {
        return;
    }

    let running = Object.values(zfsReplication.status).some(s => s.running);

    zfsReplication.pollTimer = setTimeout(function () {
        if (document.hidden) {
            FnReplicationPollSchedule();
            return;
        }

        FnReplicationStatusGet().then(FnReplicationRender);
    }, (running ? 3000 : 30000));
}

function FnReplicationPollStop() {
    if (zfsReplication.pollTimer) {
        clearTimeout(zfsReplication.pollTimer);
        zfsReplication.pollTimer = null;
    }
}

function FnReplicationStateLabel(task, status) {
    if (!status) {
        return `<span class="zfs-repl-state zfs-repl-state-pending">Not run yet</span>`;
    }

    if (status.running) {
        let progress = status.progress;
        let detail = "";

        if (progress && progress.total) {
            detail = " " + Math.min(99, Math.floor(progress.bytes / progress.total * 100)) + " %";
        } else if (progress && progress.bytes) {
            detail = " " + FnReplicationBytes(progress.bytes);
        }

        return `<span class="zfs-repl-state zfs-repl-state-running" title="${FnEscapeHtml(progress && progress.dataset ? "Sending " + progress.dataset : "Running")}"><span class="spinner spinner-xs spinner-inline"></span> Running${FnEscapeHtml(detail)}</span>`;
    }

    switch (status.state) {
        case "SUCCESS":
            return `<span class="zfs-repl-state zfs-repl-state-success" title="${FnEscapeHtml(status.message)}"><span class="fa fa-check-circle"></span> Finished</span>`;
        case "FAILED":
            return `<span class="zfs-repl-state zfs-repl-state-failed" title="${FnEscapeHtml(status.message)}"><span class="fa fa-exclamation-circle"></span> Failed</span>`;
        case "ABORTED":
            return `<span class="zfs-repl-state zfs-repl-state-aborted" title="${FnEscapeHtml(status.message)}"><span class="fa fa-exclamation-triangle"></span> Stopped</span>`;
        default:
            return `<span class="zfs-repl-state zfs-repl-state-pending">Not run yet</span>`;
    }
}

function FnReplicationRender() {
    let tbody = $("#tbody-replication");
    let admin = zfsmanager.user.admin;

    tbody.empty();

    if (!zfsReplication.loaded) {
        return;
    }

    if (zfsReplication.tasks.length === 0) {
        tbody.append(`
            <tr class="zfs-repl-empty"><td colspan="9">
                <div class="zfs-repl-empty-title">No replication tasks</div>
                <div>Replication copies datasets to another pool on this system or to another system over SSH, on a schedule, using ZFS snapshots.</div>
            </td></tr>
        `);
        return;
    }

    zfsReplication.tasks.forEach(function (task) {
        let status = zfsReplication.status[task.id];
        let enabled = (task.enabled !== false);
        let scheduled = ((task.schedule && task.schedule.preset) || "manual") !== "manual";
        let running = !!(status && status.running);
        let id = FnEscapeHtml(task.id);
        let sources = task.sources.map(FnEscapeHtml).join("<br>") + (task.recursive ? ` <span class="zfs-repl-muted">(recursive)</span>` : "");
        let last = (status && (status.finished || status.started) ? FnReplicationDate(status.finished || status.started) : "Never");
        let next = (!scheduled ? `<span class="zfs-repl-muted">Manual</span>` : (!enabled ? `<span class="zfs-repl-muted">Disabled</span>` : FnEscapeHtml(status && status.next ? FnReplicationDate(status.next) : "")));
        let disabledAttr = (admin ? "" : " disabled");

        tbody.append(`
            <tr data-task-id="${id}">
                <td><span class="table-ct-head">Name:</span><strong>${FnEscapeHtml(task.name)}</strong></td>
                <td><span class="table-ct-head">Source:</span>${sources}</td>
                <td><span class="table-ct-head">Destination:</span>${FnEscapeHtml(FnReplicationDestinationText(task))}</td>
                <td><span class="table-ct-head">Schedule:</span>${FnEscapeHtml(FnReplicationScheduleText(task))}</td>
                <td><span class="table-ct-head">Next Run:</span>${next}</td>
                <td><span class="table-ct-head">Last Run:</span>${FnEscapeHtml(last)}</td>
                <td><span class="table-ct-head">State:</span><a class="zfs-repl-log-link" data-task-id="${id}" tabindex="-1">${FnReplicationStateLabel(task, status)}</a></td>
                <td><span class="table-ct-head">Enabled:</span>
                    <label class="onoff-ct zfs-repl-enabled${scheduled ? "" : " hidden"}" title="${enabled ? "Disable" : "Enable"} the schedule"><input type="checkbox" data-task-id="${id}"${enabled ? " checked" : ""}${disabledAttr}><span class="switch-toggle"></span></label>
                </td>
                <td class="listing-ct-actionsmenu">
                    <div class="dropdown dropdown-kebab-pf">
                        <button id="btn-replication-dropdown-${id}" aria-expanded="false" aria-haspopup="true" class="btn btn-default dropdown-toggle" data-toggle="dropdown" tabIndex="-1" type="button">
                            <span class="fa fa-ellipsis-v"></span>
                        </button>
                        <ul class="dropdown-menu dropdown-menu-right" aria-labelledby="btn-replication-dropdown-${id}">
                            ${running
                ? `<li><a class="zfs-repl-action${admin ? "" : " disabled"}" data-action="stop" data-task-id="${id}" tabindex="-1">Stop</a></li>`
                : `<li><a class="zfs-repl-action${admin ? "" : " disabled"}" data-action="run" data-task-id="${id}" tabindex="-1">Run Now</a></li>`}
                            <li class="divider" role="separator"></li>
                            <li><a class="zfs-repl-action${admin && !running ? "" : " disabled"}" data-action="edit" data-task-id="${id}" tabindex="-1">Edit</a></li>
                            <li><a class="zfs-repl-action" data-action="log" data-task-id="${id}" tabindex="-1">View Log</a></li>
                            <li class="divider" role="separator"></li>
                            <li><a class="zfs-repl-action${admin && !running ? "" : " disabled"}" data-action="delete" data-task-id="${id}" tabindex="-1">Delete</a></li>
                        </ul>
                    </div>
                </td>
            </tr>
        `);
    });
}

$(document).on("click", "#btn-replication-refresh", function () {
    FnReplicationLoad();
});

$(document).on("click", ".zfs-repl-action", function (event) {
    event.preventDefault();

    if ($(this).hasClass("disabled")) {
        return;
    }

    let task = zfsReplication.tasks.find(t => t.id === $(this).attr("data-task-id"));

    if (!task) {
        return;
    }

    switch ($(this).attr("data-action")) {
        case "run":
            FnReplicationStart(task);
            break;
        case "stop":
            FnReplicationStop(task);
            break;
        case "edit":
            FnReplicationTaskModalOpen(task);
            break;
        case "log":
            FnReplicationLogModalOpen(task);
            break;
        case "delete":
            FnReplicationDeleteModalOpen(task);
            break;
    }
});

$(document).on("click", ".zfs-repl-log-link", function (event) {
    event.preventDefault();

    let task = zfsReplication.tasks.find(t => t.id === $(this).attr("data-task-id"));

    if (task) {
        FnReplicationLogModalOpen(task);
    }
});

$(document).on("change", ".zfs-repl-enabled input", function () {
    let input = $(this);
    let task = zfsReplication.tasks.find(t => t.id === input.attr("data-task-id"));

    if (!task) {
        return;
    }

    let updated = Object.assign({}, task, { enabled: input.prop("checked") });

    input.prop("disabled", true);

    FnReplicationTaskSave(updated)
        .then(function () {
            FnDisplayAlert({ status: "success", title: "Replication task " + (updated.enabled ? "enabled" : "disabled"), description: task.name, breakword: true }, { name: "replication", id: null, timeout: 4 });
        })
        .catch(function (error) {
            input.prop("checked", !updated.enabled);
            FnDisplayAlert({ status: "danger", title: "Replication task could not be changed", description: error.message, breakword: true }, { name: "replication", id: null, timeout: 6 });
        })
        .finally(function () {
            FnReplicationLoad();
        });
});

function FnReplicationStart(task) {
    FnReplicationRun(["start", task.id])
        .then(function () {
            FnDisplayAlert({ status: "info", title: "Replication task started", description: task.name, breakword: true }, { name: "replication", id: null, timeout: 4 });
        })
        .catch(function (error) {
            FnDisplayAlert({ status: "danger", title: "Replication task could not be started", description: error.message, breakword: true }, { name: "replication", id: null, timeout: 6 });
        })
        .finally(function () {
            setTimeout(FnReplicationLoad, 1000);
        });
}

function FnReplicationStop(task) {
    FnReplicationRun(["stop", task.id])
        .then(function () {
            FnDisplayAlert({ status: "info", title: "Stopping replication task", description: task.name, breakword: true }, { name: "replication", id: null, timeout: 4 });
        })
        .catch(function (error) {
            FnDisplayAlert({ status: "danger", title: "Replication task could not be stopped", description: error.message, breakword: true }, { name: "replication", id: null, timeout: 6 });
        })
        .finally(function () {
            setTimeout(FnReplicationLoad, 1500);
        });
}

//#endregion

//#region Saving

function FnReplicationConfigWrite(tasks) {
    let content = JSON.stringify({
        "#1": "COCKPIT ZFS MANAGER: REPLICATION TASKS",
        "#2": "WARNING: DO NOT EDIT, AUTO-GENERATED CONFIGURATION",
        version: 1,
        tasks: tasks
    }, null, 2) + "\n";

    return new Promise((resolve, reject) => {
        FnSpawn(["/bin/mkdir", "-p", "/etc/cockpit/zfs"], { superuser: "require" })
            .then(() => FnFileWrite(zfsReplication.configPath, content))
            .done(() => resolve())
            .fail((error) => reject(new Error((error && error.message) || String(error))));
    });
}

//Save one task (added or changed) or, with remove, delete it. The systemd timers are updated to
//match; if that fails the previous configuration is put back.
function FnReplicationTaskSave(task, remove = false) {
    let previous = zfsReplication.tasks.slice();
    let tasks = previous.filter(t => t.id !== task.id);

    if (!remove) {
        let index = previous.findIndex(t => t.id === task.id);

        if (index >= 0) {
            tasks.splice(index, 0, task);
        } else {
            tasks.push(task);
        }
    }

    return FnReplicationConfigWrite(tasks)
        .then(() => FnReplicationRun(["sync"]))
        .then(function () {
            zfsReplication.tasks = tasks;
        })
        .catch(function (error) {
            return FnReplicationConfigWrite(previous)
                .then(() => FnReplicationRun(["sync"]))
                .catch(() => { })
                .then(() => { throw error; });
        });
}

//#endregion

//#region Modals

//Pressing Enter in a field must not submit (and reload) the page
$(document).on("submit", "#modal-replication-task form, .zfs-alerts-form", function (event) {
    event.preventDefault();
});

function FnReplicationModalsRegister() {
    $("#modals").append(`
        <div id="modal-replication-task" aria-hidden="true" class="modal fade" data-backdrop="static" role="dialog" tabindex="-1"></div>
        <div id="modal-replication-log" aria-hidden="true" class="modal fade" role="dialog" tabindex="-1"></div>
        <div id="modal-replication-delete" aria-hidden="true" class="modal fade" data-backdrop="static" role="dialog" tabindex="-1"></div>
        <div id="modal-replication-sshkey" aria-hidden="true" class="modal fade" role="dialog" tabindex="-1"></div>
    `);
}

$(document).on("click", "#btn-replication-create", function () {
    if (!$(this).hasClass("disabled")) {
        FnReplicationTaskModalOpen(null);
    }
});

$(document).on("click", "#btn-replication-sshkey", function () {
    FnReplicationSshKeyModalOpen();
});

function FnReplicationSwitch(id, label, checked, help = "") {
    return `
        <div role="group" class="zfs-repl-switch">
            <label id="${id}" class="onoff-ct"><input type="checkbox"${checked ? " checked" : ""}><span class="switch-toggle"></span></label><span>${label}</span>
            ${help ? `<a data-placement="right" data-toggle="tooltip" tabindex="-1" title="${FnEscapeHtml(help)}"><span class="fa fa-info-circle"></span></a>` : ""}
        </div>
    `;
}

function FnReplicationField(id, label, control, help = "") {
    return `
        <label class="control-label" for="${id}">${label}${help ? ` <a data-placement="right" data-toggle="tooltip" tabindex="-1" title="${FnEscapeHtml(help)}"><span class="fa fa-info-circle"></span></a>` : ""}</label>
        <div id="validationwrapper-${id}" class="ct-validation-wrapper">
            ${control}
            <span id="helpblock-${id}" class="help-block hidden"></span>
        </div>
    `;
}

function FnReplicationTaskModalOpen(task) {
    let adding = !task;
    let options;

    task = task || {
        id: "",
        name: "",
        enabled: true,
        sources: [],
        recursive: true,
        transport: "local",
        ssh: { host: "", port: 22, user: "root", sudo: false },
        target: "",
        schedule: { preset: "daily", calendar: "" },
        prefix: "",
        retention: { source: 14, target: 30 },
        options: {}
    };
    options = Object.assign({ properties: true, compressed: true, largeblock: true, embed: true, raw: false, rollback: true, readonly: true, mount: false, resumable: false, resync: false }, task.options || {});
    zfsReplication.editing = (adding ? null : task);

    let ssh = Object.assign({ host: "", port: 22, user: "root", sudo: false }, task.ssh || {});
    let schedule = Object.assign({ preset: "manual", calendar: "" }, task.schedule || {});
    let retention = Object.assign({ source: 0, target: 0 }, task.retention || {});
    let scheduleOptions = Object.keys(zfsReplicationSchedules).map(key => `<option value="${key}"${schedule.preset === key ? " selected" : ""}>${zfsReplicationSchedules[key]}</option>`).join("");

    let content = `
        <div class="modal-dialog modal-lg">
            <div class="modal-content">
                <div class="modal-header">
                    <h4 class="modal-title">${adding ? "Add Replication Task" : "Edit Replication Task"}</h4>
                </div>
                <div class="modal-body zfs-repl-modal">
                    <form class="ct-form" autocomplete="off">
                        ${FnReplicationField("input-replication-name", "Name", `<input id="input-replication-name" class="form-control" type="text" maxlength="100" value="${FnEscapeHtml(task.name)}">`)}

                        <div class="zfs-repl-heading">Source</div>
                        ${FnReplicationField("list-replication-sources", "Datasets", `
                            <input id="input-replication-sources-filter" class="form-control zfs-repl-filter" type="search" placeholder="Filter datasets">
                            <div id="list-replication-sources" class="zfs-repl-datasets"><div class="spinner spinner-sm"></div></div>
                        `, "Select one or more file systems or volumes. With one source, it is received as the destination dataset. With several, each is received inside the destination under its own name.")}
                        <label class="control-label">Options</label>
                        ${FnReplicationSwitch("switch-replication-recursive", "Include child datasets (recursive)", task.recursive)}

                        <div class="zfs-repl-heading">Destination</div>
                        <label class="control-label" for="select-replication-transport">Destination System</label>
                        <div>
                            <select id="select-replication-transport" class="form-control">
                                <option value="local"${task.transport !== "ssh" ? " selected" : ""}>On this system</option>
                                <option value="ssh"${task.transport === "ssh" ? " selected" : ""}>Remote system over SSH</option>
                            </select>
                        </div>
                        <div class="zfs-repl-ssh${task.transport === "ssh" ? "" : " hidden"}">
                            ${FnReplicationField("input-replication-ssh-host", "Host", `<input id="input-replication-ssh-host" class="form-control" type="text" placeholder="backup.example.com" value="${FnEscapeHtml(ssh.host)}">`)}
                        </div>
                        <div class="zfs-repl-ssh${task.transport === "ssh" ? "" : " hidden"}">
                            ${FnReplicationField("input-replication-ssh-port", "Port", `<input id="input-replication-ssh-port" class="form-control zfs-repl-number" type="number" min="1" max="65535" value="${FnEscapeHtml(ssh.port)}">`)}
                        </div>
                        <div class="zfs-repl-ssh${task.transport === "ssh" ? "" : " hidden"}">
                            ${FnReplicationField("input-replication-ssh-user", "User", `<input id="input-replication-ssh-user" class="form-control" type="text" value="${FnEscapeHtml(ssh.user)}">`, "The remote user must be able to run zfs receive: root, a user with sudo for zfs without a password, or a user given the rights with zfs allow.")}
                        </div>
                        <div class="zfs-repl-ssh${task.transport === "ssh" ? "" : " hidden"}">
                            <label class="control-label"></label>
                            <div>
                                ${FnReplicationSwitch("switch-replication-ssh-sudo", "Run zfs with sudo on the remote system", ssh.sudo)}
                                <div class="zfs-repl-ssh-actions">
                                    <button id="btn-replication-ssh-test" class="btn btn-default" type="button">Test Connection</button>
                                    <button id="btn-replication-ssh-key" class="btn btn-link" type="button">Show SSH Public Key</button>
                                    <span id="text-replication-ssh-test" class="zfs-repl-test-result"></span>
                                </div>
                            </div>
                        </div>
                        ${FnReplicationField("input-replication-target", "Dataset", `<input id="input-replication-target" class="form-control" type="text" list="datalist-replication-target" placeholder="backup/data" value="${FnEscapeHtml(task.target)}"><datalist id="datalist-replication-target"></datalist>`, "The dataset to receive into, such as backup/data. It is created on the first run. Its parent must be in an existing pool.")}

                        <div class="zfs-repl-heading">Schedule</div>
                        <label class="control-label" for="select-replication-schedule">Run</label>
                        <div>
                            <select id="select-replication-schedule" class="form-control">${scheduleOptions}</select>
                        </div>
                        <div class="zfs-repl-calendar${schedule.preset === "custom" ? "" : " hidden"}">
                            ${FnReplicationField("input-replication-calendar", "Calendar", `<input id="input-replication-calendar" class="form-control" type="text" placeholder="*-*-* 02:30:00" value="${FnEscapeHtml(schedule.calendar)}">`, "A systemd calendar expression, for example <code>*-*-* 02:30:00</code> (every day at 02:30), <code>Mon..Fri 22:00</code> or <code>*:0/15</code> (every 15 minutes). See man systemd.time.")}
                        </div>
                        <div class="zfs-repl-calendar${schedule.preset === "custom" ? "" : " hidden"}">
                            <label class="control-label"></label>
                            <div><span id="text-replication-calendar-next" class="zfs-repl-muted"></span></div>
                        </div>
                        <label class="control-label"></label>
                        <div>${FnReplicationSwitch("switch-replication-enabled", "Enabled", task.enabled !== false, "A disabled task does not run on its schedule. It can still be run with Run Now.")}</div>

                        <div class="zfs-repl-heading">Snapshots</div>
                        ${FnReplicationField("input-replication-prefix", "Name Prefix", `<input id="input-replication-prefix" class="form-control" type="text" placeholder="repl" value="${FnEscapeHtml(task.prefix)}"><div class="zfs-repl-muted" id="text-replication-prefix-example"></div>`, "Snapshots are named prefix-YYYY-MM-DD_HH-MM-SS. Only snapshots with this prefix are removed by retention, so give each task its own prefix.")}
                        ${FnReplicationField("input-replication-keep-source", "Keep on Source", `<input id="input-replication-keep-source" class="form-control zfs-repl-number" type="number" min="0" value="${FnEscapeHtml(retention.source)}"> <span class="zfs-repl-muted">snapshots (0 keeps all)</span>`)}
                        ${FnReplicationField("input-replication-keep-target", "Keep on Destination", `<input id="input-replication-keep-target" class="form-control zfs-repl-number" type="number" min="0" value="${FnEscapeHtml(retention.target)}"> <span class="zfs-repl-muted">snapshots (0 keeps all)</span>`)}

                        <div class="zfs-repl-heading">Transfer</div>
                        <label class="control-label">Send</label>
                        <div>
                            ${FnReplicationSwitch("switch-replication-properties", "Include dataset properties", options.properties, "zfs send -p. The mountpoint property is not applied to the destination, so it can not hide the source's file systems.")}
                            ${FnReplicationSwitch("switch-replication-raw", "Raw (keep encrypted datasets encrypted)", options.raw, "zfs send -w. Encrypted data is sent as it is stored and the destination does not need the key. Needed to send encrypted datasets with their properties.")}
                            ${FnReplicationSwitch("switch-replication-compressed", "Compressed", options.compressed, "zfs send -c. Blocks stay compressed as stored on disk.")}
                            ${FnReplicationSwitch("switch-replication-largeblock", "Large blocks and embedded data", options.largeblock && options.embed, "zfs send -L -e.")}
                        </div>
                        <label class="control-label">Receive</label>
                        <div>
                            ${FnReplicationSwitch("switch-replication-readonly", "Make destination read only", options.readonly, "Sets readonly=on on the destination so it is not changed between runs, which would stop incremental replication.")}
                            ${FnReplicationSwitch("switch-replication-rollback", "Roll back destination changes before receiving", options.rollback, "zfs receive -F. Changes made on the destination since its last snapshot are discarded.")}
                            ${FnReplicationSwitch("switch-replication-mount", "Mount received file systems", options.mount)}
                            ${FnReplicationSwitch("switch-replication-resumable", "Save state of interrupted transfers", options.resumable, "zfs receive -s. Keeps partial data of a transfer that is cut off.")}
                            ${FnReplicationSwitch("switch-replication-resync", "Replicate from scratch if incremental is not possible", options.resync, "When the destination has no snapshot in common with the source, its snapshots are destroyed and the whole dataset is sent again. Without this, the run fails instead.")}
                        </div>
                    </form>
                    <div id="alert-replication-task" class="hidden"></div>
                </div>
                <div class="modal-footer">
                    <div></div>
                    <div id="spinner-replication-task" class="dialog-wait-ct pull-left hidden">
                        <div class="spinner spinner-sm"></div><span></span>
                    </div>
                    <div class="modal-ct-buttons">
                        <button class="btn btn-default cancel" data-dismiss="modal" tabindex="-1" type="button">Cancel</button>
                        <button id="btn-replication-task-apply" class="btn btn-primary apply" tabindex="-1" type="button">${adding ? "Add" : "Save"}</button>
                    </div>
                </div>
            </div>
        </div>
    `;

    $("#modal-replication-task").empty().append(content).modal("show");

    //Suggest a prefix from the name while the prefix has not been typed in
    $("#input-replication-prefix").data("touched", !adding);
    FnReplicationPrefixExample();
    FnReplicationDatasetsLoad(task.sources);

    if (schedule.preset === "custom") {
        FnReplicationCalendarCheck();
    }
}

function FnReplicationPrefixExample() {
    let prefix = $("#input-replication-prefix").val() || "repl";
    let now = new Date();
    let pad = n => String(n).padStart(2, "0");
    let stamp = now.getFullYear() + "-" + pad(now.getMonth() + 1) + "-" + pad(now.getDate()) + "_" + pad(now.getHours()) + "-" + pad(now.getMinutes()) + "-" + pad(now.getSeconds());

    $("#text-replication-prefix-example").text("Example: @" + prefix + "-" + stamp);
}

$(document).on("input", "#input-replication-name", function () {
    if (!$("#input-replication-prefix").data("touched")) {
        let slug = $(this).val().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);

        $("#input-replication-prefix").val(slug ? "repl-" + slug : "");
        FnReplicationPrefixExample();
    }
});

$(document).on("input", "#input-replication-prefix", function () {
    $(this).data("touched", true);
    FnReplicationPrefixExample();
});

$(document).on("change", "#select-replication-transport", function () {
    let remote = $(this).val() === "ssh";

    $(".zfs-repl-ssh").toggleClass("hidden", !remote);
    FnReplicationTargetSuggestions();
});

$(document).on("change", "#select-replication-schedule", function () {
    let custom = $(this).val() === "custom";

    $(".zfs-repl-calendar").toggleClass("hidden", !custom);

    if (custom) {
        $("#input-replication-calendar").focus();
        FnReplicationCalendarCheck();
    }
});

let zfsReplicationCalendarTimer = null;

$(document).on("input", "#input-replication-calendar", function () {
    clearTimeout(zfsReplicationCalendarTimer);
    zfsReplicationCalendarTimer = setTimeout(FnReplicationCalendarCheck, 400);
});

function FnReplicationCalendarCheck() {
    let expression = $("#input-replication-calendar").val().trim();
    let text = $("#text-replication-calendar-next");

    if (!expression) {
        text.text("");
        return Promise.resolve(false);
    }

    return FnReplicationRun(["check-calendar", expression])
        .then(function (data) {
            if ($("#input-replication-calendar").val().trim() === expression) {
                FnReplicationFieldError("input-replication-calendar", "");
                text.text(data.trim() ? "Next run: " + data.trim() : "");
            }
            return true;
        })
        .catch(function (error) {
            if ($("#input-replication-calendar").val().trim() === expression) {
                text.text("");
                FnReplicationFieldError("input-replication-calendar", error.message);
            }
            return false;
        });
}

function FnReplicationDatasetsLoad(selected = []) {
    let list = $("#list-replication-sources");

    FnSpawn(["/sbin/zfs", "list", "-H", "-o", "name,type", "-t", "filesystem,volume", "-s", "name"], { superuser: "try", err: "message" })
        .done(function (data) {
            zfsReplication.datasets = (data || "").split("\n").filter(l => l).map(l => {
                let parts = l.split("\t");

                return { name: parts[0], type: parts[1] };
            });

            list.empty();

            //Sources picked earlier that no longer exist are still shown, so they can be unticked
            selected.filter(s => !zfsReplication.datasets.some(d => d.name === s)).forEach(s => zfsReplication.datasets.push({ name: s, type: "missing" }));

            if (zfsReplication.datasets.length === 0) {
                list.append(`<div class="zfs-repl-muted">No datasets found.</div>`);
            }

            zfsReplication.datasets.forEach(function (dataset) {
                let depth = dataset.name.split("/").length - 1;

                list.append(`
                    <label class="zfs-repl-dataset" data-depth="${depth}" data-name="${FnEscapeHtml(dataset.name.toLowerCase())}">
                        <input type="checkbox" value="${FnEscapeHtml(dataset.name)}"${selected.includes(dataset.name) ? " checked" : ""}>
                        <span>${FnEscapeHtml(dataset.name)}</span>
                        ${dataset.type === "volume" ? `<span class="zfs-repl-muted">volume</span>` : ""}
                        ${dataset.type === "missing" ? `<span class="zfs-repl-state-failed">not found</span>` : ""}
                    </label>
                `);
            });

            //Inline styles are blocked by the content security policy: indent through the CSSOM
            list.find(".zfs-repl-dataset").each(function () {
                this.style.paddingLeft = (Number(this.getAttribute("data-depth")) * 1.25) + "rem";
            });

            FnReplicationTargetSuggestions();
        })
        .fail(function (error, data) {
            list.empty().append(`<div class="zfs-repl-state-failed">Datasets could not be listed: ${FnEscapeHtml(data || (error && error.message) || error)}</div>`);
        });
}

$(document).on("input", "#input-replication-sources-filter", function () {
    let filter = $(this).val().toLowerCase();

    $("#list-replication-sources .zfs-repl-dataset").each(function () {
        $(this).toggleClass("hidden", filter !== "" && !$(this).attr("data-name").includes(filter));
    });
});

$(document).on("change", "#list-replication-sources input", function () {
    FnReplicationFieldError("list-replication-sources", "");
});

//For a destination on this system, suggest existing datasets
function FnReplicationTargetSuggestions() {
    let datalist = $("#datalist-replication-target").empty();

    if ($("#select-replication-transport").val() === "local") {
        zfsReplication.datasets.filter(d => d.type === "filesystem").forEach(d => datalist.append($("<option>").attr("value", d.name)));
    }
}

function FnReplicationFieldError(id, message) {
    $("#validationwrapper-" + id).toggleClass("has-error", !!message);
    $("#helpblock-" + id).toggleClass("hidden", !message).text(message || "");
}

$(document).on("click", "#btn-replication-ssh-test", function () {
    let button = $(this);
    let result = $("#text-replication-ssh-test");
    let host = $("#input-replication-ssh-host").val().trim();
    let port = $("#input-replication-ssh-port").val().trim() || "22";
    let user = $("#input-replication-ssh-user").val().trim();
    let sudo = $("#switch-replication-ssh-sudo input").prop("checked") ? "1" : "0";

    if (!zfsReplicationHostRe.test(host) || host.startsWith("-") || !zfsReplicationUserRe.test(user) || !/^\d+$/.test(port)) {
        result.attr("class", "zfs-repl-test-result zfs-repl-state-failed").text("Enter a host, port and user first.");
        return;
    }

    button.prop("disabled", true);
    result.attr("class", "zfs-repl-test-result zfs-repl-muted").text("Connecting...");

    FnReplicationRun(["keygen"])
        .then(() => FnReplicationRun(["test-ssh", host, port, user, sudo]))
        .then(function (data) {
            let pools = [];

            try {
                pools = JSON.parse(data).pools || [];
            } catch (error) { }

            result.attr("class", "zfs-repl-test-result zfs-repl-state-success").text("Connected. Remote pools: " + (pools.length ? pools.join(", ") : "none"));
        })
        .catch(function (error) {
            let message = error.message;

            if (/Permission denied/i.test(message)) {
                message += ". Add the SSH public key to the remote user's ~/.ssh/authorized_keys.";
            }

            result.attr("class", "zfs-repl-test-result zfs-repl-state-failed").text("Failed: " + message);
        })
        .finally(function () {
            button.prop("disabled", false);
        });
});

$(document).on("click", "#btn-replication-ssh-key", function () {
    FnReplicationSshKeyModalOpen();
});

//Read the form into a task. Returns null and marks the fields when something is wrong.
function FnReplicationTaskFromForm() {
    let valid = true;
    let fail = function (id, message) {
        FnReplicationFieldError(id, message);
        valid = false;
    };
    let editing = zfsReplication.editing;
    let task = {
        id: (editing ? editing.id : FnReplicationNewId()),
        name: $("#input-replication-name").val().trim(),
        enabled: $("#switch-replication-enabled input").prop("checked"),
        sources: $("#list-replication-sources input:checked").map(function () { return $(this).val(); }).get(),
        recursive: $("#switch-replication-recursive input").prop("checked"),
        transport: $("#select-replication-transport").val(),
        target: $("#input-replication-target").val().trim().replace(/\/+$/, ""),
        schedule: { preset: $("#select-replication-schedule").val(), calendar: $("#input-replication-calendar").val().trim() },
        prefix: $("#input-replication-prefix").val().trim(),
        retention: { source: Number($("#input-replication-keep-source").val() || 0), target: Number($("#input-replication-keep-target").val() || 0) },
        options: {
            properties: $("#switch-replication-properties input").prop("checked"),
            raw: $("#switch-replication-raw input").prop("checked"),
            compressed: $("#switch-replication-compressed input").prop("checked"),
            largeblock: $("#switch-replication-largeblock input").prop("checked"),
            embed: $("#switch-replication-largeblock input").prop("checked"),
            readonly: $("#switch-replication-readonly input").prop("checked"),
            rollback: $("#switch-replication-rollback input").prop("checked"),
            mount: $("#switch-replication-mount input").prop("checked"),
            resumable: $("#switch-replication-resumable input").prop("checked"),
            resync: $("#switch-replication-resync input").prop("checked")
        }
    };

    $("#modal-replication-task .has-error").removeClass("has-error");
    $("#modal-replication-task .help-block").addClass("hidden").text("");

    if (!task.name) {
        fail("input-replication-name", "Name can not be empty.");
    } else if (zfsReplication.tasks.some(t => t.id !== task.id && t.name.toLowerCase() === task.name.toLowerCase())) {
        fail("input-replication-name", "Another task already has this name.");
    }

    if (task.sources.length === 0) {
        fail("list-replication-sources", "Select at least one dataset.");
    } else if (task.recursive && task.sources.some(a => task.sources.some(b => a !== b && b.startsWith(a + "/")))) {
        fail("list-replication-sources", "With child datasets included, do not also select a child of another selected dataset.");
    } else if (task.sources.length > 1) {
        let names = task.sources.map(s => s.split("/").pop());

        if (new Set(names).size !== names.length) {
            fail("list-replication-sources", "Selected datasets must have different names, as each is received inside the destination under its own name.");
        }
    }

    if (task.transport === "ssh") {
        task.ssh = {
            host: $("#input-replication-ssh-host").val().trim(),
            port: Number($("#input-replication-ssh-port").val() || 22),
            user: $("#input-replication-ssh-user").val().trim(),
            sudo: $("#switch-replication-ssh-sudo input").prop("checked")
        };

        if (!zfsReplicationHostRe.test(task.ssh.host) || task.ssh.host.startsWith("-")) {
            fail("input-replication-ssh-host", "Enter a host name or IP address.");
        }
        if (!Number.isInteger(task.ssh.port) || task.ssh.port < 1 || task.ssh.port > 65535) {
            fail("input-replication-ssh-port", "Enter a port from 1 to 65535.");
        }
        if (!zfsReplicationUserRe.test(task.ssh.user)) {
            fail("input-replication-ssh-user", "Enter a user name.");
        }
    }

    if (!task.target) {
        fail("input-replication-target", "Enter the dataset to receive into.");
    } else if (!zfsReplicationDatasetRe.test(task.target) || task.target.includes("@") || task.target.includes("//")) {
        fail("input-replication-target", "Dataset name contains invalid characters.");
    } else if (task.sources.length === 1 && !task.target.includes("/")) {
        fail("input-replication-target", "Enter a dataset inside the pool, such as " + task.target + "/" + task.sources[0].split("/").pop() + ".");
    } else if (task.transport === "local") {
        let targets = FnReplicationTargets(task.sources, task.target);
        let overlaps = task.sources.some(source => targets.some(target => target === source || target.startsWith(source + "/") || source.startsWith(target + "/")));

        if (overlaps) {
            fail("input-replication-target", "The destination can not be a source dataset, inside one or contain one.");
        }
    }

    if (task.schedule.preset === "custom" && !task.schedule.calendar) {
        fail("input-replication-calendar", "Enter a calendar expression.");
    }

    if (!zfsReplicationPrefixRe.test(task.prefix)) {
        fail("input-replication-prefix", "Use letters, numbers, hyphen (-), underscore (_), period (.) and colon (:). It must begin with a letter or number.");
    } else if (zfsReplication.tasks.some(t => t.id !== task.id && t.prefix === task.prefix && t.sources.some(s => task.sources.includes(s)))) {
        fail("input-replication-prefix", "Another task uses this prefix for the same dataset. Their retention would remove each other's snapshots.");
    }

    ["source", "target"].forEach(function (side) {
        if (!Number.isInteger(task.retention[side]) || task.retention[side] < 0) {
            fail("input-replication-keep-" + side, "Enter 0 or a whole number.");
        }
    });

    if (!valid) {
        let first = $("#modal-replication-task .has-error").first();

        if (first.length) {
            first[0].scrollIntoView({ block: "center" });
        }
    }

    return (valid ? task : null);
}

$(document).on("click", "#btn-replication-task-apply", function () {
    let button = $(this);
    let task = FnReplicationTaskFromForm();

    if (!task) {
        return;
    }

    button.prop("disabled", true);
    $("#spinner-replication-task").removeClass("hidden").find("span").text("Saving...");

    let check = (task.schedule.preset === "custom" ? FnReplicationCalendarCheck() : Promise.resolve(true));

    check
        .then(function (ok) {
            if (!ok) {
                throw new Error("The schedule is not valid.");
            }
            return FnReplicationTaskSave(task);
        })
        .then(function () {
            $("#modal-replication-task").modal("hide");
            FnDisplayAlert({ status: "success", title: "Replication task " + (zfsReplication.editing ? "saved" : "added"), description: task.name, breakword: true }, { name: "replication", id: null, timeout: 4 });
            FnReplicationLoad();
        })
        .catch(function (error) {
            $("#alert-replication-task").removeClass("hidden").html(FnDisplayInlineAlert({ status: "danger", title: "Replication task could not be saved", description: error.message }, { name: "replication-task", id: null, hidden: false }));
        })
        .finally(function () {
            button.prop("disabled", false);
            $("#spinner-replication-task").addClass("hidden");
        });
});

function FnReplicationLogModalOpen(task) {
    let status = zfsReplication.status[task.id] || {};
    let history = (status.history || []).map(h => `
        <tr>
            <td>${FnEscapeHtml(FnReplicationDate(h.started))}</td>
            <td>${FnReplicationStateLabel(task, { state: h.state, message: h.message })}</td>
            <td>${FnEscapeHtml(FnReplicationBytes(h.bytes))}</td>
            <td class="zfs-repl-message">${FnEscapeHtml(h.message)}</td>
        </tr>
    `).join("");

    $("#modal-replication-log").empty().append(`
        <div class="modal-dialog modal-lg">
            <div class="modal-content">
                <div class="modal-header">
                    <h4 class="modal-title">Replication Log: ${FnEscapeHtml(task.name)}</h4>
                </div>
                <div class="modal-body">
                    <div class="zfs-repl-heading">Last Run</div>
                    <pre id="pre-replication-log" class="zfs-repl-log">Loading...</pre>
                    <div class="zfs-repl-heading">History</div>
                    ${history ? `
                        <table class="table zfs-repl-history">
                            <thead><tr><th>Started</th><th>State</th><th>Sent</th><th>Message</th></tr></thead>
                            <tbody>${history}</tbody>
                        </table>` : `<div class="zfs-repl-muted">This task has not run yet.</div>`}
                </div>
                <div class="modal-footer">
                    <div></div>
                    <div class="modal-ct-buttons">
                        <button id="btn-replication-log-refresh" class="btn btn-default" data-task-id="${FnEscapeHtml(task.id)}" type="button">Refresh</button>
                        <button class="btn btn-default" data-dismiss="modal" type="button">Close</button>
                    </div>
                </div>
            </div>
        </div>
    `).modal("show");

    FnReplicationLogLoad(task);
}

function FnReplicationLogLoad(task) {
    FnReplicationRun(["log", task.id])
        .then(data => $("#pre-replication-log").text(data || "The log is empty."))
        .catch(error => $("#pre-replication-log").text("The log could not be read: " + error.message));
}

$(document).on("click", "#btn-replication-log-refresh", function () {
    let task = zfsReplication.tasks.find(t => t.id === $(this).attr("data-task-id"));

    if (task) {
        FnReplicationLogLoad(task);
    }
});

function FnReplicationDeleteModalOpen(task) {
    $("#modal-replication-delete").empty().append(`
        <div class="modal-dialog">
            <div class="modal-content">
                <div class="modal-header">
                    <h4 class="modal-title">Delete Replication Task</h4>
                </div>
                <div class="modal-body">
                    <div class="modal-ct-bodytext-1">Delete the replication task <strong>${FnEscapeHtml(task.name)}</strong>?</div>
                    <div class="zfs-repl-muted">Its schedule is removed. Snapshots and data it already replicated are kept on both systems.</div>
                </div>
                <div class="modal-footer">
                    <div></div>
                    <div id="spinner-replication-delete" class="dialog-wait-ct pull-left hidden">
                        <div class="spinner spinner-sm"></div><span>Deleting...</span>
                    </div>
                    <div class="modal-ct-buttons">
                        <button class="btn btn-default cancel" data-dismiss="modal" type="button">Cancel</button>
                        <button id="btn-replication-delete-apply" class="btn btn-danger apply" data-task-id="${FnEscapeHtml(task.id)}" type="button">Delete</button>
                    </div>
                </div>
            </div>
        </div>
    `).modal("show");
}

$(document).on("click", "#btn-replication-delete-apply", function () {
    let button = $(this);
    let task = zfsReplication.tasks.find(t => t.id === button.attr("data-task-id"));

    if (!task) {
        return;
    }

    button.prop("disabled", true);
    $("#spinner-replication-delete").removeClass("hidden");

    FnReplicationTaskSave(task, true)
        .then(function () {
            FnDisplayAlert({ status: "success", title: "Replication task deleted", description: task.name, breakword: true }, { name: "replication", id: null, timeout: 4 });
        })
        .catch(function (error) {
            FnDisplayAlert({ status: "danger", title: "Replication task could not be deleted", description: error.message, breakword: true }, { name: "replication", id: null, timeout: 6 });
        })
        .finally(function () {
            $("#modal-replication-delete").modal("hide");
            FnReplicationLoad();
        });
});

function FnReplicationSshKeyModalOpen() {
    let modal = $("#modal-replication-sshkey");

    modal.empty().append(`
        <div class="modal-dialog modal-lg">
            <div class="modal-content">
                <div class="modal-header">
                    <h4 class="modal-title">Replication SSH Key</h4>
                </div>
                <div class="modal-body">
                    <div class="modal-ct-bodytext-1">Replication to remote systems signs in with this key. Add the public key to <code>~/.ssh/authorized_keys</code> of the user on each destination system:</div>
                    <pre id="pre-replication-sshkey" class="zfs-repl-log zfs-repl-key">Loading...</pre>
                    <div class="zfs-repl-muted">On the destination, for example: <code>echo '&lt;key&gt;' &gt;&gt; ~/.ssh/authorized_keys</code>. The remote host key is trusted the first time it connects.</div>
                </div>
                <div class="modal-footer">
                    <div></div>
                    <div class="modal-ct-buttons">
                        <button id="btn-replication-sshkey-copy" class="btn btn-default" type="button">Copy</button>
                        <button class="btn btn-primary" data-dismiss="modal" type="button">Close</button>
                    </div>
                </div>
            </div>
        </div>
    `);

    //Opened from the task dialog: stack above it
    modal.modal("show");

    FnReplicationRun(["keygen"])
        .then(function (data) {
            zfsReplication.publicKey = data.trim();
            $("#pre-replication-sshkey").text(zfsReplication.publicKey);
        })
        .catch(error => $("#pre-replication-sshkey").text("The SSH key could not be created: " + error.message));
}

$(document).on("click", "#btn-replication-sshkey-copy", function () {
    let button = $(this);

    if (!zfsReplication.publicKey || !navigator.clipboard) {
        return;
    }

    navigator.clipboard.writeText(zfsReplication.publicKey)
        .then(() => button.text("Copied"))
        .catch(() => button.text("Copy failed"));
});

//Bootstrap 3 modals do not stack: keep the scroll lock while a dialog is still open underneath
$(document).on("hidden.bs.modal", "#modal-replication-sshkey", function () {
    if ($(".modal.in").length) {
        $("body").addClass("modal-open");
    }
});

$(document).on("show.bs.modal", "#modal-replication-sshkey", function () {
    if ($("#modal-replication-task").hasClass("in")) {
        $(this).css("z-index", 1060);
        setTimeout(() => $(".modal-backdrop").last().css("z-index", 1055), 0);
    }
});

//#endregion
