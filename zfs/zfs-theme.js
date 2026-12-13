/*
 * This file is part of Cockpit ZFS Manager.
 *
 * Follows the Cockpit shell's Light / Dark / Default (auto) style setting, the same way Cockpit's
 * own pages do (pkg/lib/cockpit-dark-theme). The shell stores the choice in localStorage under
 * "shell:style"; this page shares the shell's origin, so it can read it and react to changes live.
 *
 * Loaded as an external file before the stylesheets so the page never flashes white.
 */

(function () {
    "use strict";

    const DARK_CLASSES = ["pf-v6-theme-dark", "zfs-theme-dark"];
    const media = window.matchMedia ? window.matchMedia("(prefers-color-scheme: dark)") : null;

    function storedStyle() {
        try {
            return window.localStorage.getItem("shell:style");
        } catch (error) {
            return null;
        }
    }

    function setDarkMode(style) {
        style = style || storedStyle() || "auto";

        const dark = style === "dark" || (style === "auto" && media !== null && media.matches);

        DARK_CLASSES.forEach(name => document.documentElement.classList.toggle(name, dark));
    }

    //Style changed in another window or tab
    window.addEventListener("storage", event => {
        if (event.key === "shell:style") {
            setDarkMode();
        }
    });

    //Style changed from the shell's own switcher (localStorage does not fire an event in the same window)
    window.addEventListener("cockpit-style", event => {
        if (event instanceof CustomEvent && event.detail) {
            setDarkMode(event.detail.style);
        }
    });

    //Operating system theme changed while set to Default (auto)
    if (media !== null) {
        const onChange = () => setDarkMode();

        if (media.addEventListener) {
            media.addEventListener("change", onChange);
        } else if (media.addListener) {
            media.addListener(onChange);
        }
    }

    setDarkMode();
})();
