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

//The ZFS Backup page: Replication, Rsync, Cloud Sync, Cloud Credentials and Alerts. It shares
//zfs-common.js with the ZFS Pools page and has the same zfsmanager object the shared code reads.

let zfsmanager = {
    cockpit: {
        datelocale: (navigator.languages && navigator.languages.length ? navigator.languages[0] : (navigator.userLanguage || navigator.language || navigator.browserLanguage || cockpit.language)),
        legacy: (cockpit.info && cockpit.info["version"] < 207),
        permission: null
    },
    user: {
        admin: false,
        name: ""
    }
};

//#region Sections

//Each section has a load (called when it is shown) and optionally a leave (called when another is shown)
const zfsSections = {
    replication: { load: () => FnReplicationLoad(), leave: () => FnReplicationPollStop(), render: () => FnReplicationRender() },
    rsync: { load: () => FnBackupLoad("rsync"), leave: () => FnBackupPollStop(), render: () => FnBackupRender() },
    cloudsync: { load: () => FnBackupLoad("cloud"), leave: () => FnBackupPollStop(), render: () => FnBackupRender() },
    credentials: { load: () => FnBackupCredentialsLoad(), render: () => FnBackupCredentialsRender() },
    alerts: { load: () => FnAlertsLoad() }
};
const zfsSectionDefault = "replication";
let zfsSectionCurrent = null;

function FnSectionFromLocation() {
    let section = cockpit.location.path[0];

    return (Object.prototype.hasOwnProperty.call(zfsSections, section) ? section : zfsSectionDefault);
}

function FnSectionShow(section) {
    if (!Object.prototype.hasOwnProperty.call(zfsSections, section)) {
        section = zfsSectionDefault;
    }

    $(".zfs-nav-link").each(function () {
        let active = $(this).attr("data-section") === section;

        $(this).toggleClass("active", active).attr("aria-selected", active ? "true" : "false");
    });
    Object.keys(zfsSections).forEach(name => $("#section-" + name).toggleClass("hidden", name !== section));

    if (zfsSectionCurrent && zfsSectionCurrent !== section && zfsSections[zfsSectionCurrent].leave) {
        zfsSections[zfsSectionCurrent].leave();
    }

    zfsSectionCurrent = section;
    zfsSections[section].load();
}

$(document).on("click", ".zfs-nav-link", function (event) {
    event.preventDefault();

    let section = $(this).attr("data-section");

    cockpit.location.go(section === zfsSectionDefault ? [] : [section]);
});

//#endregion

//#region Startup

function FnBackupPagePermission() {
    let admin = zfsmanager.user.admin;

    $(".zfs-section-privileged").toggleClass("disabled", !admin).prop("disabled", !admin);
    $("#alert-backup-permission").toggleClass("hidden", admin);

    if (zfsSectionCurrent && zfsSections[zfsSectionCurrent].render) {
        zfsSections[zfsSectionCurrent].render();
    }
}

$(document).ready(function () {
    zfsmanager.cockpit.permission = cockpit.permission({ admin: true });

    $(zfsmanager.cockpit.permission).on("changed", function () {
        let first = !zfsReplication.ready;

        zfsmanager.user.admin = !!zfsmanager.cockpit.permission.allowed;
        zfsmanager.user.name = (zfsmanager.cockpit.permission.user ? zfsmanager.cockpit.permission.user.name : "");

        //The tasks are loaded only once it is known whether the user may manage them
        zfsReplication.ready = true;
        zfsBackup.ready = true;
        FnBackupPagePermission();

        if (first) {
            FnSectionShow(FnSectionFromLocation());
        }
    });

    $(cockpit).on("locationchanged", function () {
        if (zfsReplication.ready) {
            FnSectionShow(FnSectionFromLocation());
        }
    });

    FnReplicationModalsRegister();
    FnBackupModalsRegister();

    $("#container").removeClass("hidden");
});

//#endregion
