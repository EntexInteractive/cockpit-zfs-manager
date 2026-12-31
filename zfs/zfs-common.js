/*
 * This file is part of Cockpit ZFS Manager.
 *
 * Cockpit ZFS Manager is free software; you can redistribute it and/or modify it
 * under the terms of the GNU Lesser General Public License as published by the
 * Free Software Foundation; either version 3 of the License, or (at your option)
 * any later version.
 *
 * Helpers shared by the ZFS Pools page (index.html) and the ZFS Backup page (backup.html).
 * Each page defines a zfsmanager object before calling them: the alert helpers read
 * zfsmanager.cockpit.legacy.
 */

//#region Helper Functions

//Escape a value for safe insertion into HTML text or a quoted HTML attribute
function FnEscapeHtml(value) {
    if (value === null || value === undefined) {
        return "";
    }

    return String(value)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

//Write a file as root without a shell. cockpit.file().replace() writes atomically.
function FnFileWrite(path, content) {
    return cockpit.file(path, { superuser: "require" }).replace(content);
}

//Read a file as root without a shell. Resolves with null when the file does not exist.
function FnFileRead(path) {
    return cockpit.file(path, { superuser: "require" }).read();
}

//Run a command without a shell. Arguments are passed as-is, so nothing in them can be read as shell syntax.
//Standard input (for example a passphrase) is passed with options.input and is never logged.
function FnSpawn(command, options = {}) {
    let spawnOptions = { err: options.err || "out" };

    if (options.superuser) {
        spawnOptions.superuser = options.superuser;
    }
    if (options.environ) {
        spawnOptions.environ = options.environ;
    }

    let process = cockpit.spawn(command, spawnOptions);

    if (options.input !== undefined) {
        process.input(options.input);
    }

    return process;
}

//Event handlers for dynamically built HTML used to be inline <script> blocks, which required a
//static CSP nonce. They are now real functions: FnScriptRegister() stores the handler with its
//values and returns an inert <template> marker; the handler runs as soon as the marker is inserted.
const zfsScripts = {
    counter: 0,
    pending: new Map()
};

function FnScriptRegister(handler, values) {
    const id = "zfs-run-" + (++zfsScripts.counter);

    zfsScripts.pending.set(id, () => handler(values));

    return `<template data-zfs-run="` + id + `"></template>`;
}

function FnScriptRunPending() {
    if (zfsScripts.pending.size == 0) {
        return;
    }

    document.querySelectorAll("template[data-zfs-run]").forEach(element => {
        const id = element.getAttribute("data-zfs-run");
        const run = zfsScripts.pending.get(id);

        element.remove();

        if (run) {
            zfsScripts.pending.delete(id);

            try {
                run();
            } catch (error) {
                console.error(error);
            }
        }
    });
}

//Run handlers right after jQuery inserts HTML, the same moment jQuery used to run inline scripts
["append", "prepend", "before", "after", "html", "replaceWith", "appendTo", "prependTo", "insertBefore", "insertAfter", "replaceAll"].forEach(name => {
    const original = $.fn[name];

    $.fn[name] = function () {
        const result = original.apply(this, arguments);

        FnScriptRunPending();

        return result;
    };
});

//Fallback for markers inserted any other way
new MutationObserver(() => FnScriptRunPending()).observe(document.documentElement, { childList: true, subtree: true });

function FnFormatBytes(data = { base2: true, decimals: 0, value }) {
    if (data.value == 0) {
        return "0 B";
    }

    data.bytes = (data.base2 ? 1024 : 1000);
    data.sizes = (data.base2 ? ["B", "KiB", "MiB", "GiB", "TiB", "PiB", "EiB", "ZiB"] : ["B", "KB", "MB", "GB", "TB", "PB", "EB", "ZB"]);
    data.integer = Math.floor(Math.log(data.value) / Math.log(data.bytes));
    data.decimals = (data.decimals <= 0 ? 0 : data.decimals);

    data.sizefriendly = parseFloat((data.value / Math.pow(data.bytes, data.integer)).toFixed(data.decimals)).toString() + " " + data.sizes[data.integer];

    if (data.sizefriendly == "NaN undefined") {
        data.sizefriendly = "-";
    }

    return data.sizefriendly;
}

//#endregion

//#region Display Alert

function FnDisplayAlert(notification = { status, title, description, breakword: false }, toast = { name, id, timeout: 4 }) {
    //Titles and descriptions are text unless the caller explicitly passes trusted HTML with html: true
    if (!notification.html) {
        notification = Object.assign({}, notification, { title: FnEscapeHtml(notification.title), description: (notification.description === null || notification.description === undefined ? notification.description : FnEscapeHtml(notification.description)) });
    }

    if (zfsmanager.cockpit.legacy) { //Dirty way of handling alerts for PF3 and PF4
        FnDisplayAlertLegacy({ status: notification.status, title: notification.title, description: notification.description, breakword: notification.breakword }, { name: toast.name, id: toast.id, timeout: toast.timeout });

        return;
    }

    toast.timeout = ($.isNumeric(toast.timeout) ? toast.timeout : 4);
    toast.uniqueid = (new Date).getTime() + "-" + Math.round(Math.random() * 20);

    switch (notification.status) {
        case "danger":
            toast.icon = "fa fa-exclamation-circle";
            toast.statusaria = "Danger";
            break;
        case "info":
            toast.icon = "fa fa-info-circle";
            toast.statusaria = "Information";
            break;
        case "success":
            toast.icon = "fa fa-check-circle";
            toast.statusaria = "Success";
            break;
        case "warning":
            toast.icon = "fa fa-exclamation-triangle";
            toast.statusaria = "Warning";
            break;
        default:
            notification.status = "";
            toast.icon = "fa fa-bell";
            toast.statusaria = "Default";
            break;
    }

    notification.output = `
        <li id="alert-${toast.name}${(toast.id ? `-` + toast.id : ``)}-${toast.uniqueid}">
            <div aria-label="${toast.statusaria} alert" class="pf-c-alert ${(notification.status ? `pf-m-` + notification.status : ``)}">
                <div class="pf-c-alert__icon">
                    <i aria-hidden="true" class="${toast.icon}"></i>
                </div>
                <h4 class="pf-c-alert__title"><span class="pf-screen-reader">${toast.statusaria} alert:</span>${notification.title}</h4>
                ${(notification.description ? `<div class="pf-c-alert__description ` + (notification.breakword ? `break-word` : ``) + `"><p>` + notification.description + `</p></div>` : ``)}
                <div class="pf-c-alert__action">
                    <button aria-label="Close ${toast.statusaria} alert: ${notification.title}" class="pf-c-button pf-m-plain" type="button">
                        <i aria-hidden="true" class="fa fa-times"></i>
                    </button>
                </div>
            </div>

		    ${FnScriptRegister(function (__v) {
                $("#alert-" + __v[0] + "" + __v[1] + "-" + __v[2] + " .pf-c-alert__action").on("click",".pf-c-button",function(){
                    $("#alert-" + __v[3] + "" + __v[4] + "-" + __v[5] + "").fadeTo(150, 0).slideUp(150, function () {
                        $(this).remove();
                    });
                });

			    setTimeout(function () {
				    $("#alert-" + __v[6] + "" + __v[7] + "-" + __v[8] + "").fadeTo(500, 0).slideUp(500, function () {
					    $(this).remove();
				    });
			    }, __v[9]);
}, [toast.name, (toast.id ? `-` + toast.id : ``), toast.uniqueid, toast.name, (toast.id ? `-` + toast.id : ``), toast.uniqueid, toast.name, (toast.id ? `-` + toast.id : ``), toast.uniqueid, (toast.timeout * 1000)])}
        </li>
    `;

    $("#alerts-notifications").append(notification.output);
}

function FnDisplayAlertLegacy(notification = { status, title, description, breakword: false }, toast = { name, id, timeout: 4 }) {
    toast.timeout = ($.isNumeric(toast.timeout) ? toast.timeout : 4);
    toast.uniqueid = (new Date).getTime() + "-" + Math.round(Math.random() * 20);

    switch (notification.status) {
        case "danger":
            toast.icon = "pficon pficon-error-circle-o";
            break;
        case "success":
            toast.icon = "pficon pficon-ok";
            break;
        case "warning":
            toast.icon = "pficon pficon-warning-triangle-o";
            break;
        default:
            notification.status = "info";
            toast.icon = "pficon pficon-info";            
            break;
    }

    notification.output = `
        <div id="toast-${toast.name}${(toast.id ? `-` + toast.id : ``)}-${toast.uniqueid}" class="toast-pf alert alert-${notification.status} alert-dismissable">
            <button aria-hidden="true" class="close" data-dismiss="alert" tabIndex="-1" type="button">
                <span aria-hidden="true" class="pficon pficon-close"></span>
            </button>
            <span aria-hidden="true" class="${toast.icon}"></span>
            <span><strong>${notification.title}${(notification.description ? `:` : ``)}</strong> <span class="toast-ct-description ${(notification.breakword ? `break-word` : ``)}">${(notification.description ? notification.description : ``)}</span></span>

		    ${FnScriptRegister(function (__v) {
			    setTimeout(function () {
				    $("#toast-" + __v[0] + "" + __v[1] + "-" + __v[2] + "").fadeTo(500, 0).slideUp(500, function () {
					    $(this).remove();
				    });
			    }, __v[3]);
}, [toast.name, (toast.id ? `-` + toast.id : ``), toast.uniqueid, (toast.timeout * 1000)])}
        </div>
    `;

    $("#alerts-notifications-legacy").append(notification.output);
}

function FnDisplayInlineAlert(notification = { status, title, description }, inline = { name, id, hidden: false }) {
    //Titles and descriptions are text unless the caller explicitly passes trusted HTML with html: true
    if (!notification.html) {
        notification = Object.assign({}, notification, { title: FnEscapeHtml(notification.title), description: (notification.description === null || notification.description === undefined ? notification.description : FnEscapeHtml(notification.description)) });
    }

    if (zfsmanager.cockpit.legacy) { //Dirty way of handling alerts for PF3 and PF4
        return FnDisplayInlineAlertLegacy({ status: notification.status, title: notification.title, description: notification.description }, { name: inline.name, id: inline.id, hidden: inline.hidden });
    }

    switch (notification.status) {
        case "danger":
            inline.icon = "fa fa-exclamation-circle";
            inline.statusaria = "Danger";
            break;
        case "info":
            inline.icon = "fa fa-info-circle";
            inline.statusaria = "Information";
            break;
        case "success":
            inline.icon = "fa fa-check-circle";
            inline.statusaria = "Success";
            break;
        case "warning":
            inline.icon = "fa fa-exclamation-triangle";
            inline.statusaria = "Warning";
            break;
        default:
            notification.status = "";
            inline.icon = "fa fa-bell";
            inline.statusaria = "Default";
            break;
    }

    notification.output = `
        <div ` + (inline.name ? `id="alert-` + inline.name + (inline.id ? `-` + inline.id : ``) + `"` : ``) + ` class="pf-c-alert pf-m-inline ` + (notification.status ? `pf-m-` + notification.status : ``) + ` ` + (inline.hidden ? `hidden` : ``) + `" aria-label="Inline ` + inline.statusaria + ` alert">
	        <div class="pf-c-alert__icon">
		        <i class="` + inline.icon + `" aria-hidden="true"></i>
	        </div>
	        <h4 class="pf-c-alert__title"><span class="pf-screen-reader">` + inline.statusaria + ` inline alert:</span>` + notification.title + `</h4>
            ` + (notification.description ? `<div class="pf-c-alert__description"><p>` + notification.description + `</p></div>` : ``) + `
        </div>
    `;

    return notification.output;
}

function FnDisplayInlineAlertLegacy(notification = { status, title, description }, inline = { name, id, hidden: false }) {
    switch (notification.status) {
        case "danger":
            inline.icon = "pficon pficon-error-circle-o";
            break;
        case "success":
            inline.icon = "pficon pficon-ok";
            break;
        case "warning":
            inline.icon = "pficon pficon-warning-triangle-o";
            break;
        default:
            notification.status = "info";
            inline.icon = "pficon pficon-info";
            break;
    }

    notification.output = `
        <div ` + (inline.name ? `id="alert-` + inline.name + (inline.id ? `-` + inline.id : ``) + `"` : ``) + ` class="alert ` + (notification.status ? `alert-` + notification.status : ``) + ` ` + (inline.hidden ? `hidden` : ``) + `"><span class="` + inline.icon + `"></span><span>` + notification.title + (notification.description ? `: ` + notification.description : ``) + `</span></div>
    `;

    return notification.output;
}

//#endregion
