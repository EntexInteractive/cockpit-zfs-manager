/*
 * This file is part of Cockpit ZFS Manager.
 *
 * Cockpit ZFS Manager is free software; you can redistribute it and/or modify it
 * under the terms of the GNU Lesser General Public License as published by the
 * Free Software Foundation; either version 3 of the License, or (at your option)
 * any later version.
 *
 * Alerts section: email alerts for ZFS events (from the ZFS Event Daemon), pool health and
 * capacity (checked hourly) and replication tasks. Settings are stored in
 * /etc/cockpit/zfs/alerts.json and applied by alerts/zfs-alerts.py.
 */

"use strict";

const zfsAlerts = {
    configPath: "/etc/cockpit/zfs/alerts.json",
    config: null,
    status: null
};

const zfsAlertsEmailRe = /^[^@\s<>,;"]+@[^@\s<>,;"]+$/;

const zfsAlertsDefaults = {
    enabled: false,
    recipients: [],
    sender: "",
    method: "sendmail",
    smtp: { host: "", port: 587, security: "starttls", user: "" },
    events: { faults: true, errors: true, scrub: false, resilver: true, capacity: true, replication_failure: true, replication_success: false, backup_failure: true, backup_success: false },
    capacity_threshold: 80,
    interval: 3600
};

const zfsAlertsEvents = [
    { key: "faults", label: "Pool or device faults", help: "A disk is faulted, degraded, removed or can not be opened, or a pool is not healthy. Checked as ZFS reports it and every hour." },
    { key: "errors", label: "Read, write and checksum errors", help: "I/O errors, checksum errors, data errors (damaged files), stalled and slow I/O." },
    { key: "resilver", label: "Resilver finished" },
    { key: "scrub", label: "Scrub finished" },
    { key: "capacity", label: "Pool capacity above the threshold", help: "Checked every hour. Reported again at most once a day, and again when the pool passes 95 %." },
    { key: "replication_failure", label: "Replication task failed", help: "Also sent when a failing task works again." },
    { key: "replication_success", label: "Replication task finished" },
    { key: "backup_failure", label: "Rsync or cloud sync task failed", help: "Also sent when a failing task works again. Dry runs are never mailed." },
    { key: "backup_success", label: "Rsync or cloud sync task finished" }
];

function FnAlertsRun(args, input) {
    return FnPackageScriptRun("alerts/zfs-alerts.py", args, input);
}

function FnAlertsMerge(data) {
    let config = JSON.parse(JSON.stringify(zfsAlertsDefaults));

    Object.keys(data || {}).forEach(function (key) {
        if (config[key] && typeof config[key] === "object" && !Array.isArray(config[key]) && typeof data[key] === "object") {
            Object.assign(config[key], data[key]);
        } else if (key in config) {
            config[key] = data[key];
        }
    });

    return config;
}

function FnAlertsLoad() {
    if (typeof zfsReplication !== "undefined" && !zfsReplication.ready) {
        return Promise.resolve();
    }

    $("#spinner-alerts").removeClass("hidden");

    return FnFileRead(zfsAlerts.configPath)
        .then(function (content) {
            let data = {};

            try {
                data = (content ? JSON.parse(content) : {});
            } catch (error) {
                FnDisplayAlert({ status: "danger", title: "Alert settings could not be read", description: zfsAlerts.configPath + " is not valid JSON", breakword: true }, { name: "alerts", id: null, timeout: 6 });
            }

            zfsAlerts.config = FnAlertsMerge(data);

            return FnAlertsRun(["status"])
                .then(function (output) {
                    try {
                        zfsAlerts.status = JSON.parse(output);
                    } catch (error) {
                        zfsAlerts.status = null;
                    }
                })
                .catch(function (error) {
                    zfsAlerts.status = null;
                    console.warn("Alerts, Status: Failed, Message: " + error.message);
                });
        })
        .catch(function (error) {
            zfsAlerts.config = FnAlertsMerge({});
            FnDisplayAlert({ status: "danger", title: "Alert settings could not be loaded", description: (error && error.message) || String(error), breakword: true }, { name: "alerts", id: null, timeout: 6 });
        })
        .finally(function () {
            $("#spinner-alerts").addClass("hidden");
            FnAlertsRender();
        });
}

function FnAlertsStatusRender() {
    let status = zfsAlerts.status;
    let items = [];

    if (!status) {
        return "";
    }

    let item = (ok, text) => `<li class="${ok ? "zfs-repl-state-success" : "zfs-repl-state-failed"}"><span class="fa ${ok ? "fa-check-circle" : "fa-exclamation-circle"}"></span> ${text}</li>`;

    if (!status.zed.directory) {
        items.push(item(false, "The ZFS Event Daemon (ZED) configuration directory was not found: alerts for ZFS events can not be sent. Health and capacity are still checked every hour."));
    } else {
        items.push(item(status.zed.active, "ZFS Event Daemon (zfs-zed) " + (status.zed.active ? "is running" : "is not running: start and enable zfs-zed.service to get alerts as events happen")));

        if (status.enabled) {
            items.push(item(status.zed.installed, (status.zed.installed ? "Event hook installed in " : "Event hook not installed yet in ") + FnEscapeHtml(status.zed.directory)));
        }
    }

    if (status.enabled) {
        items.push(item(status.timer, "Hourly health and capacity check " + (status.timer ? "is scheduled" : "is not scheduled")));
    }

    if (zfsAlerts.config.method === "sendmail") {
        items.push(item(!!status.sendmail, (status.sendmail ? "sendmail found at " + FnEscapeHtml(status.sendmail) : "sendmail was not found: install a mail transfer agent (such as Postfix or msmtp-mta), or send through an SMTP server")));
    }

    return `<ul class="zfs-alerts-checks">${items.join("")}</ul>`;
}

function FnAlertsRender() {
    let config = zfsAlerts.config;

    if (!config) {
        return;
    }

    let status = zfsAlerts.status || {};
    let admin = zfsmanager.user.admin;
    let smtp = config.smtp;
    let intervals = [[900, "15 minutes"], [3600, "1 hour"], [21600, "6 hours"], [86400, "24 hours"], [0, "Do not hold back"]];

    let events = zfsAlertsEvents.map(e => FnReplicationSwitch("switch-alerts-event-" + e.key, e.label, !!config.events[e.key], e.help || "")).join("");
    let history = (status.history || []).map(h => `
        <tr>
            <td>${FnEscapeHtml(FnReplicationDate(h.time))}</td>
            <td>${FnEscapeHtml(h.subject)}</td>
            <td>${h.ok ? `<span class="zfs-repl-state-success"><span class="fa fa-check-circle"></span> Sent</span>` : `<span class="zfs-repl-state-failed" title="${FnEscapeHtml(h.error)}"><span class="fa fa-exclamation-circle"></span> Not sent</span> <span class="zfs-repl-message">${FnEscapeHtml(h.error)}</span>`}</td>
        </tr>
    `).join("");

    $("#body-alerts").empty().append(`
        <form class="ct-form zfs-alerts-form" autocomplete="off">
            <label class="control-label">Email Alerts</label>
            <div>${FnReplicationSwitch("switch-alerts-enabled", "Send email alerts", config.enabled)}</div>
            <label class="control-label"></label>
            <div>${FnAlertsStatusRender()}</div>

            <div class="zfs-repl-heading">Email</div>
            ${FnReplicationField("input-alerts-recipients", "Send To", `<input id="input-alerts-recipients" class="form-control" type="text" placeholder="admin@example.com" value="${FnEscapeHtml(config.recipients.join(", "))}">`, "One or more email addresses, separated by commas.")}
            ${FnReplicationField("input-alerts-sender", "From", `<input id="input-alerts-sender" class="form-control" type="text" placeholder="zfs@${FnEscapeHtml(window.location.hostname || "localhost")}" value="${FnEscapeHtml(config.sender)}">`, "Optional. Many SMTP servers only accept mail from the address of the account used to sign in.")}
            <label class="control-label" for="select-alerts-method">Send With</label>
            <div>
                <select id="select-alerts-method" class="form-control">
                    <option value="sendmail"${config.method === "sendmail" ? " selected" : ""}>This system's mail service (sendmail)</option>
                    <option value="smtp"${config.method === "smtp" ? " selected" : ""}>SMTP server</option>
                </select>
            </div>
            <div class="zfs-alerts-smtp${config.method === "smtp" ? "" : " hidden"}">
                ${FnReplicationField("input-alerts-smtp-host", "SMTP Server", `<input id="input-alerts-smtp-host" class="form-control" type="text" placeholder="smtp.example.com" value="${FnEscapeHtml(smtp.host)}">`)}
            </div>
            <div class="zfs-alerts-smtp${config.method === "smtp" ? "" : " hidden"}">
                <label class="control-label" for="select-alerts-smtp-security">Security</label>
                <div class="zfs-alerts-inline">
                    <select id="select-alerts-smtp-security" class="form-control">
                        <option value="starttls"${smtp.security === "starttls" ? " selected" : ""}>STARTTLS</option>
                        <option value="ssl"${smtp.security === "ssl" ? " selected" : ""}>SSL/TLS</option>
                        <option value="none"${smtp.security === "none" ? " selected" : ""}>None (not encrypted)</option>
                    </select>
                    <span>Port</span>
                    <input id="input-alerts-smtp-port" class="form-control zfs-repl-number" type="number" min="1" max="65535" value="${FnEscapeHtml(smtp.port)}">
                </div>
            </div>
            <div class="zfs-alerts-smtp${config.method === "smtp" ? "" : " hidden"}">
                ${FnReplicationField("input-alerts-smtp-user", "User", `<input id="input-alerts-smtp-user" class="form-control" type="text" placeholder="Leave empty to send without signing in" value="${FnEscapeHtml(smtp.user)}">`)}
            </div>
            <div class="zfs-alerts-smtp${config.method === "smtp" ? "" : " hidden"}">
                ${FnReplicationField("input-alerts-smtp-password", "Password", `<input id="input-alerts-smtp-password" class="form-control" type="password" autocomplete="new-password" placeholder="${status.password ? "Saved (type to change)" : ""}">`, "Stored in a file only root can read.")}
            </div>
            <div class="zfs-alerts-smtp${config.method === "smtp" && status.password ? "" : " hidden"}">
                <label class="control-label"></label>
                <div>${FnReplicationSwitch("switch-alerts-smtp-password-clear", "Remove the saved password", false)}</div>
            </div>

            <div class="zfs-repl-heading">Alert When</div>
            <label class="control-label">Events</label>
            <div>${events}</div>
            ${FnReplicationField("input-alerts-threshold", "Capacity Threshold", `<input id="input-alerts-threshold" class="form-control zfs-repl-number" type="number" min="1" max="99" value="${FnEscapeHtml(config.capacity_threshold)}"> <span class="zfs-repl-muted">% full</span>`)}
            <label class="control-label" for="select-alerts-interval">Repeat Alerts</label>
            <div>
                <select id="select-alerts-interval" class="form-control zfs-alerts-interval">
                    ${intervals.map(i => `<option value="${i[0]}"${Number(config.interval) === i[0] ? " selected" : ""}>${i[0] ? "At most every " + i[1] : i[1]}</option>`).join("")}
                </select>
                <a data-placement="right" data-toggle="tooltip" tabindex="-1" title="The same alert (for example errors on one disk) is not sent again within this time."><span class="fa fa-info-circle"></span></a>
            </div>

            <label class="control-label"></label>
            <div class="zfs-alerts-actions">
                <button id="btn-alerts-save" class="btn btn-primary zfs-section-privileged" type="button"${admin ? "" : " disabled"}>Save</button>
                <button id="btn-alerts-test" class="btn btn-default zfs-section-privileged" type="button"${admin ? "" : " disabled"}>Save and Send Test Email</button>
                <span id="spinner-alerts-save" class="hidden"><span class="spinner spinner-xs spinner-inline"></span> <span></span></span>
            </div>
        </form>

        <div class="zfs-repl-heading">Recent Alerts</div>
        ${history ? `
            <table class="table zfs-repl-history">
                <thead><tr><th>Time</th><th>Subject</th><th>Result</th></tr></thead>
                <tbody>${history}</tbody>
            </table>` : `<div class="zfs-repl-muted">No alerts have been sent yet.</div>`}
    `);

    if (!admin) {
        $("#body-alerts input, #body-alerts select").prop("disabled", true);
    }
}

$(document).on("change", "#select-alerts-method", function () {
    let smtp = $(this).val() === "smtp";

    $(".zfs-alerts-smtp").toggleClass("hidden", !smtp);
    $("#switch-alerts-smtp-password-clear").closest(".zfs-alerts-smtp").toggleClass("hidden", !smtp || !(zfsAlerts.status && zfsAlerts.status.password));
});

$(document).on("change", "#select-alerts-smtp-security", function () {
    let ports = { starttls: 587, ssl: 465, none: 25 };
    let port = $("#input-alerts-smtp-port");

    //Follow the security choice while the port is still one of the usual ones
    if (["587", "465", "25", ""].includes(port.val())) {
        port.val(ports[$(this).val()]);
    }
});

$(document).on("click", "#btn-alerts-refresh", function () {
    FnAlertsLoad();
});

function FnAlertsFromForm() {
    let valid = true;
    let fail = function (id, message) {
        FnReplicationFieldError(id, message);
        valid = false;
    };
    let config = FnAlertsMerge(zfsAlerts.config);

    $("#body-alerts .has-error").removeClass("has-error");
    $("#body-alerts .help-block").addClass("hidden").text("");

    config.enabled = $("#switch-alerts-enabled input").prop("checked");
    config.recipients = $("#input-alerts-recipients").val().split(/[,;\s]+/).map(a => a.trim()).filter(a => a);
    config.sender = $("#input-alerts-sender").val().trim();
    config.method = $("#select-alerts-method").val();
    config.smtp = {
        host: $("#input-alerts-smtp-host").val().trim(),
        port: Number($("#input-alerts-smtp-port").val() || 0),
        security: $("#select-alerts-smtp-security").val(),
        user: $("#input-alerts-smtp-user").val().trim()
    };
    zfsAlertsEvents.forEach(e => config.events[e.key] = $("#switch-alerts-event-" + e.key + " input").prop("checked"));
    config.capacity_threshold = Number($("#input-alerts-threshold").val() || 0);
    config.interval = Number($("#select-alerts-interval").val());

    if (config.enabled && config.recipients.length === 0) {
        fail("input-alerts-recipients", "Enter at least one email address.");
    } else if (config.recipients.some(a => !zfsAlertsEmailRe.test(a))) {
        fail("input-alerts-recipients", "Not a valid email address: " + config.recipients.find(a => !zfsAlertsEmailRe.test(a)));
    }

    if (config.sender && !zfsAlertsEmailRe.test(config.sender)) {
        fail("input-alerts-sender", "Not a valid email address.");
    }

    if (config.method === "smtp") {
        if (!/^[A-Za-z0-9._:\[\]-]+$/.test(config.smtp.host)) {
            fail("input-alerts-smtp-host", "Enter the SMTP server's host name or IP address.");
        }
        if (!Number.isInteger(config.smtp.port) || config.smtp.port < 1 || config.smtp.port > 65535) {
            fail("input-alerts-smtp-host", "Enter a port from 1 to 65535 for the SMTP server.");
        }
    }

    if (!Number.isInteger(config.capacity_threshold) || config.capacity_threshold < 1 || config.capacity_threshold > 99) {
        fail("input-alerts-threshold", "Enter a percentage from 1 to 99.");
    }

    return (valid ? config : null);
}

function FnAlertsSave(config) {
    let password = $("#input-alerts-smtp-password").val();
    let clear = $("#switch-alerts-smtp-password-clear input").prop("checked");
    let content = JSON.stringify(Object.assign({
        "#1": "COCKPIT ZFS MANAGER: EMAIL ALERTS",
        "#2": "WARNING: DO NOT EDIT, AUTO-GENERATED CONFIGURATION",
        version: 1
    }, config), null, 2) + "\n";

    return new Promise((resolve, reject) => {
        FnSpawn(["/bin/mkdir", "-p", "/etc/cockpit/zfs"], { superuser: "require" })
            .then(() => FnFileWrite(zfsAlerts.configPath, content))
            .done(() => resolve())
            .fail((error) => reject(new Error((error && error.message) || String(error))));
    })
        .then(function () {
            //The password never goes into the settings file or onto the command line
            if (password || clear) {
                return FnAlertsRun(["set-password"], clear && !password ? "" : password);
            }
        })
        .then(() => FnAlertsRun(["sync"]))
        .then(function () {
            zfsAlerts.config = config;
        });
}

function FnAlertsSaveClick(test) {
    let config = FnAlertsFromForm();
    let spinner = $("#spinner-alerts-save");

    if (!config) {
        return;
    }

    if (test && config.recipients.length === 0) {
        FnReplicationFieldError("input-alerts-recipients", "Enter at least one email address.");
        return;
    }

    $("#btn-alerts-save, #btn-alerts-test").prop("disabled", true);
    spinner.removeClass("hidden").find("span").last().text(test ? "Sending..." : "Saving...");

    FnAlertsSave(config)
        .then(function () {
            if (test) {
                return FnAlertsRun(["test"]).then(function () {
                    FnDisplayAlert({ status: "success", title: "Test email sent", description: "Sent to " + config.recipients.join(", ") + ". If it does not arrive, check the spam folder and the mail log.", breakword: true }, { name: "alerts", id: null, timeout: 6 });
                });
            }

            FnDisplayAlert({ status: "success", title: "Alert settings saved", description: (config.enabled ? "Email alerts are on." : "Email alerts are off."), breakword: true }, { name: "alerts", id: null, timeout: 4 });
        })
        .catch(function (error) {
            FnDisplayAlert({ status: "danger", title: (test ? "Test email could not be sent" : "Alert settings could not be saved"), description: error.message, breakword: true }, { name: "alerts", id: null, timeout: 10 });
        })
        .finally(function () {
            spinner.addClass("hidden");
            FnAlertsLoad();
        });
}

$(document).on("click", "#btn-alerts-save", function () {
    FnAlertsSaveClick(false);
});

$(document).on("click", "#btn-alerts-test", function () {
    FnAlertsSaveClick(true);
});
