'use strict';
// openvibe-sdk/svg (0.176.0): what an SVG may keep, what it may not, and the path reader under it. The cases are
// OpenVibe.Design's (test/typefaces.test.js), where the module came from, plus the shapes its item art and uploads use.
const assert = require('node:assert/strict');
const { sanitize, path, MAX_BYTES } = require('../src/svg');

// A drawing comes back rebuilt: shapes, fills and a viewBox kept.
const good = sanitize('<svg viewBox="0 0 24 24"><g fill="#333"><path d="M4 4 L20 4 L20 20 L4 20 Z"/></g><circle cx="12" cy="12" r="3" fill="#fff"/></svg>');
assert.equal(good.ok, true, good.why);
assert.match(good.svg, /^<svg[^>]*viewBox="0 0 24 24"/);
assert.match(good.svg, /<path d="M4 4L20 4L20 20L4 20Z"\/>|<path d="M4 4 ?L20 4 ?L20 20 ?L4 20 ?Z"\/>/);
assert.match(good.svg, /<circle[^>]*r="3"/);
// Gradients that point at a local id stay (item art uses them).
const grad = sanitize('<svg viewBox="0 0 64 64"><defs><linearGradient id="g"><stop offset="0" stop-color="#f00"/></linearGradient></defs><rect width="64" height="64" fill="url(#g)"/></svg>');
assert.equal(grad.ok, true, grad.why);
assert.match(grad.svg, /fill="url\(#g\)"/);

// Hostile drawings are refused, never half-kept.
for (const hostile of [
    '<svg viewBox="0 0 24 24"><script>alert(1)</script></svg>',
    '<svg viewBox="0 0 24 24"><path d="M0 0 L1 1" onclick="alert(1)"/></svg>',
    '<svg viewBox="0 0 24 24"><a href="javascript:alert(1)"><path d="M0 0 L1 1"/></a></svg>',
    '<svg viewBox="0 0 24 24"><image href="https://evil.example/x.png"/></svg>',
    '<svg viewBox="0 0 24 24"><foreignObject><div>x</div></foreignObject></svg>',
    '<svg viewBox="0 0 24 24"><rect width="1" height="1" fill="url(https://evil.example/#x)"/></svg>',
    '<!DOCTYPE svg [<!ENTITY x "y">]><svg viewBox="0 0 24 24"></svg>',
    '<svg viewBox="0 0 24 24"><style>*{background:url(https://evil.example)}</style></svg>',
    '<svg viewBox="0 0 24 24"><use href="#a"/></svg>',
]) {
    const r = sanitize(hostile);
    assert.equal(r.ok, false, `refused: ${hostile}`);
    assert.equal(typeof r.why, 'string');
}
assert.equal(sanitize('not an svg').ok, false);
assert.equal(sanitize('<svg viewBox="0 0 24 24">' + '<path d="M0 0 L1 1"/>'.repeat(Math.ceil(MAX_BYTES / 20))).ok, false, 'too big');

// The path reader: relative commands and arcs come back absolute, measured.
const p = path.parse('m2 2 l10 0 a5 5 0 0 1 0 10 z');
assert.equal(p.ok, true, p.why);
assert.ok(p.segments.every((s) => ['M', 'L', 'C', 'Q', 'Z'].includes(s.type)), 'absolute M L C Q Z only');
assert.equal(path.closed(p.segments), true);
const box = path.bbox(p.segments);
assert.ok(box.x2 >= 16.9 && box.x2 <= 17.1, `the arc's extent is measured (${box.x2})`);
assert.match(path.toData(p.segments), /^M2 2/);
for (const bad of ['', 'M0 0 L', 'hello']) assert.equal(path.parse(bad).ok, false, `refused: ${JSON.stringify(bad)}`);
// A drawing that names its namespace (every model's answer does) comes out with it once: a root with the attribute
// twice is not XML, and no browser drew it (12-12: all 120 of Live's item pictures).
{
    const named = sanitize('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128" xmlns="http://www.w3.org/2000/svg"><rect width="128" height="128" fill="#16a34a"/></svg>');
    assert.ok(named.ok, JSON.stringify(named));
    assert.strictEqual((named.svg.match(/xmlns=/g) || []).length, 1, `one xmlns (${named.svg.slice(0, 120)})`);
    const root = /^<svg([^>]*)>/.exec(named.svg)[1];
    const names = [...root.matchAll(/\s([a-zA-Z:-]+)=/g)].map((m) => m[1]);
    assert.strictEqual(new Set(names).size, names.length, `no attribute twice on the root (${root})`);
}
// 12-24: any root attribute named twice (a model's width="128" ... width="64", or fill and FILL) came out twice too, the
// same broken picture as the namespace. Every tag the cleaner writes names each attribute once, xmlns exactly once.
{
    const once = (svg) => {
        for (const [tag, name] of svg.matchAll(/<([a-zA-Z]+)((?:[^>"]|"[^"]*")*)>/g).map((m) => [m[0], m[1]])) {
            const names = [...tag.matchAll(/\s([a-zA-Z_:][\w:.-]*)="/g)].map((m) => m[1].toLowerCase());
            assert.strictEqual(new Set(names).size, names.length, `no attribute twice on <${name}> (${tag})`);
        }
        assert.strictEqual((svg.match(/\sxmlns="/g) || []).length, 1, `xmlns once (${svg.slice(0, 120)})`);
    };
    for (const drawing of [
        '<svg viewBox="0 0 128 128" width="128" width="64"><rect width="128" height="128"/></svg>',
        '<svg viewBox="0 0 128 128" Width="128" width="64" FILL="#000" fill="#16a34a"><rect width="1" height="1"/></svg>',
        '<svg XMLNS="http://www.w3.org/2000/svg" viewBox="0 0 128 128" xmlns="http://www.w3.org/2000/svg" style="fill:#000" style="fill:#fff"><rect width="1" height="1" width="2"/></svg>',
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1" viewBox="0 0 128 128" height="9" height="128"><g fill="#f00" FILL="#0f0"><circle cx="1" cy="1" r="1"/></g></svg>',
    ]) {
        const r = sanitize(drawing);
        assert.ok(r.ok, JSON.stringify(r));
        once(r.svg);
    }
    const last = sanitize('<svg viewBox="0 0 128 128" width="128" fill="#000" width="64"><rect width="1" height="1"/></svg>').svg;
    assert.match(last, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 128 128" width="64" fill="#000">/, `the last value, in the first place, as on every other element (${last})`);
}
console.log('svg: drawings rebuilt from the allowlist, hostile ones refused, path data read absolute, one namespace, each attribute once');
