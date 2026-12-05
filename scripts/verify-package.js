// Assert the packaged app.asar actually contains Rovant's main process.
// Paths are read from the asar header (they are nested JSON, so a plain grep
// cannot find them); strings are checked against the file contents.
const fs = require('fs');
const file = process.argv[2];
if (!file) { console.log('::error::no asar path given'); process.exit(1); }
const buf = fs.readFileSync(file);
const headerSize = buf.readUInt32LE(12);
const json = JSON.parse(buf.slice(16, 16 + headerSize).toString('utf8'));

const paths = [];
(function walk(node, prefix) {
    for (const [name, meta] of Object.entries(node.files || {})) {
        const cur = prefix + '/' + name;
        if (meta.files) walk(meta, cur); else paths.push(cur);
    }
})(json, '');

let fail = 0;
for (const p of ['/rovant-app/lib/electron-main.js', '/rovant-app/lib/preload.js']) {
    if (paths.includes(p)) console.log('ok    ' + p);
    else { console.log('::error::' + p + ' is missing from the package'); fail = 1; }
}
const text = buf.toString('latin1');
// Theia's preload must be reachable from ours, or the workbench never leaves
// its loading spinner. Electron allows one preload per window, so ours has to
// delegate — this is the check that would have caught 0.2.6 hanging.
for (const s of ['Rovant:get-platform', 'rovant:update:get-state', './frontend/preload.js']) {
    if (text.includes(s)) console.log('ok    ' + s);
    else { console.log('::error::' + s + ' is missing from the package'); fail = 1; }
}

// Runtime modules the main process requires. These are NOT bundled into the
// asar, so a missing vendored copy only shows up as a crash on first launch —
// which is exactly how "Cannot find module 'electron-updater'" reached a user.
const resources = require('path').dirname(file);
for (const rel of ['updater/node_modules/electron-updater/package.json']) {
    if (fs.existsSync(require('path').join(resources, rel))) console.log('ok    resources/' + rel);
    else { console.log('::error::resources/' + rel + ' is missing from the package'); fail = 1; }
}
console.log('files in package: ' + paths.length);
process.exit(fail);
