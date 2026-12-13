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
