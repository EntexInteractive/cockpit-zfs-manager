## Cockpit ZFS Manager 1.6.0-1

### Changed: two pages
* The Cockpit menu now has two entries. **ZFS Pools** is the pool, file system and share management, and **ZFS Backup** holds Replication, Rsync Tasks, Cloud Sync Tasks, Cloud Credentials and Alerts. Old `#/replication` and `#/alerts` bookmarks move to the new page

### New: Rsync tasks
* Copy a directory to (push) or from (pull) another system on a schedule, over SSH with the replication key (optionally with sudo on the remote side) or to an rsync daemon module with an optional password
* Options for archive mode, compression, deleting extra files, extended attributes, ACLs, hard links, sparse files, delayed updates and numeric IDs, plus exclude patterns and a bandwidth limit
* Pushes can copy from a ZFS snapshot taken at the start of the run, so the copy is consistent
* Test Connection checks the SSH login and rsync on the remote system, or lists the daemon's modules

### New: Cloud sync tasks and credentials
* Copy a directory to or from a bucket with rclone: Amazon S3 and S3-compatible services (Wasabi, Cloudflare R2, DigitalOcean Spaces, MinIO, Ceph and others), Backblaze B2 and Azure Blob Storage
* Sync, copy or move, with the number of parallel transfers, fast listing, storage class, empty directories and a bandwidth limit
* Optional client-side encryption with rclone crypt, with or without file name encryption
* Cloud Credentials keeps the account keys in a file only root can read; they are never shown again. Verify lists the buckets, and a credential can not be deleted while a task uses it

### For every rsync and cloud sync task
* Run Now, Stop, Dry Run (shows what would change, without changing anything), Edit, Restore (a manual task that copies the data back without deleting), View Log and Delete, progress while running, and the last 20 results
* Email alerts when a task fails or works again, and optionally after every run

### Notes
* Rsync tasks need `rsync` and cloud sync tasks need `rclone`; both are recommended by the package

## Cockpit ZFS Manager 1.5.0-1

### New: OpenZFS sections
* The Cockpit menu entry is now "OpenZFS", with a section bar at the top: Storage Pools, Replication and Alerts. Each section has its own address (`#/replication`, `#/alerts`), so it can be bookmarked and survives a reload

### New: Replication tasks
* Replication section with a task list showing source, destination, schedule, next run, last run and state, plus Run Now, Stop, Edit, View Log, Delete and an enable switch for each task
* Native `zfs send | zfs receive` to a pool on the same machine, or to a remote host over SSH (with optional sudo on the remote side). A dedicated SSH key is generated on first use, and the Test Connection button checks the login and that `zfs` works on the remote host
* Incremental sends from the newest snapshot both sides share (matched by GUID), with full sends for new file systems. Manual snapshots on the source are carried along
* Each source can be replicated recursively. One source is received as the target itself; with several sources, each is received under the target by its name
* Schedule per task as a systemd timer: hourly, daily, weekly, monthly or a custom `OnCalendar` expression, which is validated. Manual-only tasks are supported
* Retention per side: how many of the task's own snapshots to keep on the source and on the target. Only snapshots with the task's prefix are pruned, and the newest common snapshot is never removed
* Transfer options: raw sends for encrypted file systems, compressed and large-block streams, resumable receives, and a Resync option for a destination that no longer matches the source
* Received file systems are set read-only and are not mounted. Progress, the last run's log and the last 20 results are shown in the Log dialog

### New: Email alerts
* Alerts section with recipients, a sender address and delivery through the local `sendmail` or an SMTP server (STARTTLS, SSL or none, with optional login). The SMTP password is stored in a file only root can read. A Send Test Email button checks the settings
* ZFS events through a ZED zedlet: device faults and removals, I/O, checksum and data errors, and optionally finished scrubs and resilvers. Repeated events are limited to one email per pool and device in the chosen interval
* Hourly health check: an email when a pool is not ONLINE, and when a pool passes the capacity threshold (and again at 95%)
* Replication: an email when a task fails, when it works again, and optionally after every successful run
* The section shows whether ZED is running, whether the zedlet and the check timer are installed, and the most recent alerts sent

### Notes
* Replication and alerts need `python3`. Remote replication needs `openssh-client`, and ZFS event alerts need the ZFS Event Daemon (`zfs-zed`)
* The existing per-file-system replication through znapzend is unchanged

## Cockpit ZFS Manager 1.4.0-1

### New: OpenZFS 2.x features
Options for newer ZFS versions are shown only when the installed ZFS and the pool's feature flags support them, so older systems see the same choices as before.
* Logs tab for each storage pool, with three views: Command History (`zpool history`, newest first, with the user and host that ran each command), Events (`zpool events` for this pool; error reports are highlighted) and Service Log (journal of the ZFS services and ZED). Each view has a filter box and a Refresh button
* Storage Pool Features dialog now lists every feature flag the installed ZFS reports, with a friendly name, a description and its state (Active, Enabled or Not enabled). Flags added by future ZFS versions appear automatically. Selected flags are enabled one at a time with `zpool set feature@<name>=enabled`
* dRAID layouts (dRAID1, dRAID2, dRAID3 and dRAID2 with a distributed spare) when creating a storage pool (OpenZFS 2.1+), and when adding a virtual device to a pool with the dRAID feature enabled. The minimum disk count is checked
* RAIDZ expansion (OpenZFS 2.3+): RAIDZ groups get an "Expand RAIDZ (Add Disk)" action when the pool's raidz_expansion feature is enabled, and expansion progress is shown on the status tab
* ZSTD compression (zstd, zstd-1, zstd-9, zstd-19, zstd-fast) when creating or configuring a file system on a pool with zstd_compress enabled
* BLAKE3 checksum and BLAKE3 deduplication (with or without verify) on pools with the blake3 feature enabled
* File systems that already use ZSTD, gzip-N, BLAKE3 or other newer values now show the real value instead of "Off" or a blank

### Fixed
* Status tab header columns now line up with the Temp column
* Comparing ZFS versions with a different number of parts (2.3 and 2.3.9) gave the wrong result

## Cockpit ZFS Manager 1.3.2-2

### New
* Drive temperatures on the status tab. Read with smartctl without waking drives that are spun down, or from kernel sensors when smartmontools is not installed. Warm drives are shown in amber and hot drives in red

### Security
* Removed the static CSP nonce and every inline script: dynamic UI handlers are now registered functions, and the Content Security Policy only allows scripts from the package itself
* Commands no longer run through a shell: all `/bin/sh -c` calls were replaced with argument lists, and configuration files are written with `cockpit.file()`
* Passphrases are passed to `zfs` on standard input: they no longer appear in the process list or the log, and backslashes are kept as typed (existing passphrases created with the old escaping still unlock)
* Escaped device, pool, file system, user and status text before display, and validated the update check response
* Samba share names, comments and paths are sanitized before they are written to share configuration files
* Replaced the automatic removal of the Cockpit sosreport package with a warning
* Removed the unused polkit rules, which granted passwordless destructive actions
* Updated jQuery to 3.7.1 and bootstrap-slider to 11.0.2, and removed the unused Bootstrap button and carousel modules (CVE-2024-6484, CVE-2024-6485)
* Documentation links use https

### Dark mode
* Follows the Cockpit Light / Dark / Default style setting, switching live without a reload
* Dark colors match Cockpit's PatternFly 6 dark theme, with softened text and borders, rounded cards and modals, and PatternFly 6 style alerts

### Fonts and icons
* Fixed icons showing as empty boxes: the icon fonts were loaded from Cockpit, which no longer ships them, and are now bundled with the package
* All text uses Red Hat Text, Cockpit's font, instead of a mix of fallback fonts
