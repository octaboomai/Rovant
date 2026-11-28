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
for (const s of ['Rovant:get-platform', 'rovant:update:get-state']) {
    if (text.includes(s)) console.log('ok    ' + s);
    else { console.log('::error::' + s + ' is missing from the package'); fail = 1; }
}
console.log('files in package: ' + paths.length);
process.exit(fail);
