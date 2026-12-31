// Generates zfs/zfs-dark.css.
//
// Every color in the plugin's stylesheets (PatternFly 3, PatternFly 4, zfs.css) whose rule applies to
// classes the plugin uses is remapped by role (background / text / border) onto the PatternFly 6 dark
// palette that Cockpit uses, scoped under html.zfs-theme-dark. tools/zfs-dark.manual.css is appended
// last for hand-tuned surfaces and controls.
//
// Usage (from the repository root):  npm install --no-save postcss@8 && node tools/gen-dark-css.js
const postcss = require('postcss');
const fs = require('fs');
const zlib = require('zlib');
const path = require('path');
const root = path.join(__dirname, '..', 'zfs') + '/';

const sheets = [
    ['PatternFly 3', zlib.gunzipSync(fs.readFileSync(root + 'patternfly.min.css.gz')).toString()],
    ['PatternFly 4', zlib.gunzipSync(fs.readFileSync(root + 'patternfly4.min.css.gz')).toString()],
    ['zfs.css', fs.readFileSync(root + 'zfs.css', 'utf8')],
];

// Every identifier-like word in the markup/JS counts as a possibly used class
const usedText = ['zfs.js', 'index.html', 'backup.html', 'zfs-additions.js', 'zfs-common.js', 'zfs-replication.js', 'zfs-alerts.js', 'zfs-backup.js', 'zfs-backup-page.js'].map(f => fs.readFileSync(root + f, 'utf8')).join('\n');
const used = new Set(usedText.match(/[a-zA-Z][a-zA-Z0-9_-]*/g));

// ---- color helpers
const NAMED = { white: '#ffffff', black: '#000000', red: '#ff0000', gray: '#808080', grey: '#808080', silver: '#c0c0c0', blue: '#0000ff', green: '#008000', orange: '#ffa500', yellow: '#ffff00' };
const COLOR_RE = /#[0-9a-fA-F]{3,8}\b|rgba?\([^)]*\)|(?<![\w#-])(?:white|black|red|gray|grey|silver|blue|green|orange|yellow)(?![\w-])/g;

function parse(c) {
    c = c.toLowerCase();
    if (NAMED[c]) c = NAMED[c];
    let m;
    if ((m = c.match(/^#([0-9a-f]{3,8})$/))) {
        let h = m[1];
        if (h.length === 3 || h.length === 4) h = h.split('').map(x => x + x).join('');
        return { r: parseInt(h.slice(0, 2), 16), g: parseInt(h.slice(2, 4), 16), b: parseInt(h.slice(4, 6), 16), a: h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1 };
    }
    if ((m = c.match(/^rgba?\(([^)]*)\)$/))) {
        const p = m[1].split(/[\s,\/]+/).filter(Boolean).map(x => x.endsWith('%') ? parseFloat(x) * 2.55 : parseFloat(x));
        if (p.length < 3 || p.some(isNaN)) return null;
        return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? (m[1].includes('%') && p[3] > 1 ? p[3] / 255 : p[3]) : 1 };
    }
    return null;
}
function hsl({ r, g, b }) {
    r /= 255; g /= 255; b /= 255;
    const max = Math.max(r, g, b), min = Math.min(r, g, b);
    let h = 0, s = 0; const l = (max + min) / 2;
    if (max !== min) {
        const d = max - min;
        s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
        h = max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
        h *= 60;
    }
    return { h, s, l };
}
const hslStr = (h, s, l, a = 1) => a < 1 ? `hsla(${Math.round(h)}, ${Math.round(s * 100)}%, ${Math.round(l * 100)}%, ${+a.toFixed(3)})` : `hsl(${Math.round(h)}, ${Math.round(s * 100)}%, ${Math.round(l * 100)}%)`;
const withAlpha = (hex, a) => a < 1 ? `rgba(${parseInt(hex.slice(1, 3), 16)}, ${parseInt(hex.slice(3, 5), 16)}, ${parseInt(hex.slice(5, 7), 16)}, ${+a.toFixed(3)})` : hex;

// PatternFly 6 dark palette (resolved from @patternfly/patternfly 6.7 tokens-dark.scss)
const P = {
    page: '#151515',        // background secondary
    surface: '#292929',     // background primary (cards, tables)
    surfaceAlt: '#1f1f1f',  // header rows, striping
    hover: '#383838',       // background primary hover / floating
    raised: '#4d4d4d',
    text: '#e6e6e6', subtle: '#b8b8b8', muted: '#9a9a9a', disabled: '#707070',
    border: '#3d3d3d', borderControl: '#5c5c5c', borderStrong: '#707070',
};

function mapColor(raw, role, ctx) {
    const c = parse(raw);
    if (!c || c.a === 0) return raw;
    const { h, s, l } = hsl(c);
    const gray = s < 0.2 || l < 0.06 || l > 0.985;

    if (role === 'bg') {
        if (gray) {
            if (l >= 0.97) return withAlpha(ctx.interactive ? P.hover : P.surface, c.a);
            if (l >= 0.88) return withAlpha(ctx.interactive ? P.hover : P.surfaceAlt, c.a);
            if (l >= 0.7) return withAlpha(P.raised, c.a);
            if (l >= 0.45) return withAlpha('#707070', c.a);
            return raw; // already dark (tooltips, overlays)
        }
        if (l >= 0.82) return hslStr(h, Math.min(s, 0.45), ctx.interactive ? 0.24 : 0.17, c.a); // pale tints: alerts, row highlight
        return raw; // strong fills: buttons, bars, badges keep their color
    }
    if (role === 'text') {
        if (gray) {
            if (l < 0.35) return withAlpha(P.text, c.a);
            if (l < 0.6) return withAlpha(P.subtle, c.a);
            if (l < 0.85) return withAlpha(P.muted, c.a);
            return raw; // light text sits on a colored fill: keep
        }
        //Links and status text: use the PatternFly 6 dark status color for the hue
        const hue = (h + 360) % 360;
        if (hue >= 190 && hue < 240) return withAlpha('#92c5f9', c.a);   // blue / brand / links
        if (hue >= 345 || hue < 15) return withAlpha('#f89b78', c.a);    // danger
        if (hue >= 15 && hue < 40) return withAlpha('#f5921b', c.a);     // orange
        if (hue >= 40 && hue < 65) return withAlpha('#ffcc17', c.a);     // warning
        if (hue >= 65 && hue < 160) return withAlpha('#87bb62', c.a);    // success
        if (hue >= 160 && hue < 190) return withAlpha('#63bdbd', c.a);   // teal
        if (hue >= 240 && hue < 300) return withAlpha('#b6a6e9', c.a);   // purple / info
        return hslStr(h, Math.min(s, 0.85), Math.max(l, 0.72), c.a);
    }
    // border
    if (gray) {
        if (l >= 0.85) return withAlpha(P.border, c.a);
        if (l >= 0.6) return withAlpha(P.borderControl, c.a);
        if (l >= 0.3) return withAlpha(P.borderStrong, c.a);
        return withAlpha(P.border, c.a);
    }
    if (l >= 0.75) return hslStr(h, Math.min(s, 0.5), 0.35, c.a);
    return raw;
}

function roleOf(prop) {
    if (!prop.startsWith('--')) prop = prop.toLowerCase();
    if (prop.startsWith('--')) {
        //Only remap custom properties whose name states their role; palette variables are left alone
        if (/BackgroundColor|(^|-)bg($|-)|background/i.test(prop)) return 'bg';
        if (/BorderColor|(^|-)border($|-)/i.test(prop)) return 'border';
        if (/Color--(\d|dark|light)|link--Color|icon--Color|(^|-)(text|link)($|-)/.test(prop)) return 'text';
        return null;
    }
    if (prop === 'color' || prop === 'caret-color' || prop === 'fill' && false) return 'text';
    if (prop === 'background' || prop === 'background-color' || prop === 'background-image') return 'bg';
    if (/^border(-(top|right|bottom|left))?(-color)?$/.test(prop) || prop === 'outline' || prop === 'outline-color' || prop === 'column-rule-color') return 'border';
    if (prop === 'fill') return 'text';
    if (prop === 'stroke') return 'border';
    return null;
}

function selectorUsed(sel) {
    const classes = sel.match(/\.[a-zA-Z][\w-]*/g) || [];
    if (/^\s*:root\s*$/.test(sel)) return true;
    return classes.every(cl => used.has(cl.slice(1)));
}

const out = [];
let stats = { rules: 0, decls: 0 };

for (const [name, css] of sheets) {
    const ast = postcss.parse(css);
    const chunk = [];
    ast.walkRules(rule => {
        if (rule.parent && rule.parent.type === 'atrule' && /keyframes/i.test(rule.parent.name)) return;
        const selectors = rule.selectors.filter(selectorUsed);
        if (!selectors.length) return;
        const decls = [];
        rule.each(node => {
            if (node.type !== 'decl') return;
            const role = roleOf(node.prop);
            if (!role) return;
            if (/var\(/.test(node.value) && !node.prop.startsWith('--') && !COLOR_RE.test(node.value)) return;
            COLOR_RE.lastIndex = 0;
            const ctx = { interactive: /:hover|:focus|:active|\.active|\.hover|\.open|selected|highlight/i.test(selectors.join(',')) || /hover|active|focus|selected/i.test(node.prop) };
            const value = node.value.replace(COLOR_RE, m => mapColor(m, role, ctx));
            if (value === node.value) return;
            decls.push(`${node.prop}: ${value}${node.important ? ' !important' : ''};`);
        });
        if (!decls.length) return;
        const prefixed = selectors.map(sel => {
            sel = sel.trim();
            if (/^:root\b/.test(sel)) return 'html.zfs-theme-dark';
            if (/^html\b/.test(sel)) return sel.replace(/^html/, 'html.zfs-theme-dark');
            if (/^body\b/.test(sel)) return 'html.zfs-theme-dark ' + sel;
            return 'html.zfs-theme-dark ' + sel;
        });
        let block = `${prefixed.join(',\n')} {\n    ${decls.join('\n    ')}\n}`;
        // Keep media query wrappers
        let p = rule.parent;
        while (p && p.type === 'atrule') {
            if (/media|supports/i.test(p.name)) block = `@${p.name} ${p.params} {\n${block}\n}`;
            p = p.parent;
        }
        chunk.push(block);
        stats.rules++; stats.decls += decls.length;
    });
    out.push(`/* ---- Generated from ${name} ---- */\n` + chunk.join('\n\n'));
}

const header = `/*
 * This file is part of Cockpit ZFS Manager.
 *
 * Dark theme matching Cockpit (PatternFly 6). Applied when zfs-theme.js adds the zfs-theme-dark class.
 * GENERATED by tools/gen-dark-css.js: edit tools/zfs-dark.manual.css or the generator, then regenerate.
 */

`;
const manual = fs.readFileSync(path.join(__dirname, 'zfs-dark.manual.css'), 'utf8');
fs.writeFileSync(root + 'zfs-dark.css', header + out.join('\n\n') + '\n\n' + manual);
console.log(JSON.stringify(stats));
