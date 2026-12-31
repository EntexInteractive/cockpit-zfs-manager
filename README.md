# Cockpit ZFS Manager

[![GitHub Tag](https://img.shields.io/github/v/release/EntexInteractive/cockpit-zfs-manager?include_prereleases&style=flat-square&color=brightgreen)](https://github.com/EntexInteractive/cockpit-zfs-manager/releases)

**An interactive ZFS on Linux admin package for Cockpit.**

This fork updates the original Cockpit ZFS Manager by OPTIMANS and 45Drives for current Cockpit (PatternFly 6, dark mode) and OpenZFS 2.x: dRAID, RAIDZ expansion, ZSTD and BLAKE3, a feature flags dialog that lists every flag, drive temperatures and a per-pool Logs tab. It adds a ZFS Backup page with scheduled replication tasks (`zfs send` and `zfs receive`, locally or over SSH), rsync tasks, cloud sync tasks to S3-compatible storage, Backblaze B2 and Azure through rclone, and email alerts for ZFS events, pool health and backup tasks.
## Requirements

 * Cockpit: 330+
 * NFS (Optional)
 * Samba: 4+ (Optional)
 * ZFS: 0.8+ (OpenZFS 2.1 or newer for dRAID, 2.3 or newer for RAIDZ expansion)
 * smartmontools (Optional, for drive temperatures)
 * Python 3 and systemd (for replication tasks and alerts)
 * OpenSSH client (Optional, for replication and rsync to another host)
 * rsync (Optional, for rsync tasks)
 * rclone (Optional, for cloud sync tasks)
 * ZFS Event Daemon, zfs-zed (Optional, for ZFS event alerts)
 * sendmail or an SMTP server (Optional, for email alerts)

## Installation

Copy zfs folder to cockpit

```bash
$ git clone https://github.com/EntexInteractive/cockpit-zfs-manager.git
$ sudo cp -r cockpit-zfs-manager/zfs /usr/share/cockpit
```

#### Samba

Auto generated snapshot names are created in YYYY.MM.DD-HH.MM.SS format.

It is recommended to add the following properties to the Samba configuration file to allow access to Previous Versions in Windows Explorer:

```bash
$ sudo nano /etc/samba/smb.conf
```

Append to [global] section or individual share sections

```
shadow: snapdir = .zfs/snapshot
shadow: sort = desc
shadow: format = %Y.%m.%d-%H.%M.%S
shadow: localtime = yes	
vfs objects = acl_xattr shadow_copy2
```

## Using Cockpit ZFS Manager

Login to Cockpit as a privileged user. The navigation list has two entries:

 * **ZFS Pools**: storage pools, file systems, snapshots, volumes and shares
 * **ZFS Backup**: Replication, Rsync Tasks, Cloud Sync Tasks, Cloud Credentials and Alerts, switched with the bar at the top

A Welcome to Cockpit ZFS Manager modal will display and allow you to configure initial settings.

Note: Inline help is currently available in modals. Documentation will be created at a later date.


## Notes

#### Replication

Replication tasks are saved in `/etc/cockpit/zfs/replication.json`, and each scheduled task gets a `cockpit-zfs-replication-<id>.timer` systemd unit. Logs and run history are kept in `/var/lib/cockpit-zfs-manager/replication`.

 * Snapshots are named `<prefix>-YYYY-MM-DD_HH-MM-SS`. Retention only removes snapshots that match the task's prefix
 * Remote replication logs in with the key in `/etc/cockpit/zfs/replication/id_ed25519`. Add the public key (Show SSH Public Key) to the remote user's `authorized_keys`. When the remote user is not root, enable "Use sudo" and allow that user to run `zfs` without a password
 * Received file systems are set `readonly=on` and, by default, are not mounted (`zfs receive -u`)
 * Tasks can also be run from a shell: `python3 /usr/share/cockpit/zfs/replication/zfs-replicate.py run <id>`

#### Rsync and cloud sync tasks

Rsync and cloud sync tasks are saved in `/etc/cockpit/zfs/backup.json`; cloud credentials, rsync module passwords and encryption passwords in `/etc/cockpit/zfs/backup.secrets.json` (mode 0600). Each scheduled task gets a `cockpit-zfs-backup-<id>.timer` systemd unit. Logs and run history are kept in `/var/lib/cockpit-zfs-manager/backup`.

 * Rsync over SSH uses the same key as replication. A task can also copy to or from an rsync daemon module (`rsync://`), with an optional module password
 * Cloud sync runs `rclone` with the settings passed in the environment only, so no rclone configuration file is written. The Sync mode deletes files in the destination that are not in the source; Copy never deletes
 * With encryption on, files are encrypted with rclone crypt before they leave the system. Keep the password and salt: without them the files can not be read back
 * "Copy from a ZFS snapshot" takes a snapshot named `cockpit-backup-<id>-...` at the start of a push and destroys it afterwards, so the copy is consistent
 * Dry Run shows in the log what a run would copy or delete, without changing anything. Restore adds a manual task that copies the data back without deleting
 * Tasks can also be run from a shell: `python3 /usr/share/cockpit/zfs/backup/zfs-backup.py run <id>`

#### Alerts

Alert settings are saved in `/etc/cockpit/zfs/alerts.json` and the SMTP password in `/etc/cockpit/zfs/alerts.secret` (mode 0600). Saving the settings installs the `all-cockpit-zfs-alerts.sh` zedlet into the ZED directory and the hourly `cockpit-zfs-alerts-check.timer`, and removes them when alerts are turned off.

#### Storage Pools

New storage pools are created with the following properties set (not visible in Create Storage Pool modal):

 * aclinherit=passthrough
 * acltype=posixacl
 * casesensitivity=sensitive
 * normalization=formD
 * sharenfs=off
 * sharesmb=off
 * utf8only=on
 * xattr=sa

#### File Systems

New file systems are created with the following properties set (not visible in Create File System modal):

 * normalization=formD
 * utf8only=on

Passphrase is currently supported for encrypted file systems.

If SELinux contexts for Samba is selected, the following properties are set:

 * context=system_u:object_r:samba_share_t:s0
 * fscontext=system_u:object_r:samba_share_t:s0
 * defcontext=system_u:object_r:samba_share_t:s0
 * rootcontext=system_u:object_r:samba_share_t:s0

#### Samba

ZFS always creates shares in /var/lib/samba/usershares folder when ShareSMB property is enabled. This is also the case even if Cockpit ZFS Manager is managing the shares. To avoid duplicate shares of the same file system, it is recommended to configure a different usershares folder path if required or to disable usershares in the Samba configuration file.

If enabled, Cockpit ZFS Manager manages shares for the file systems only. Samba global configuration will need to be configured externally.
