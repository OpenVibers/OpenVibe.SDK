'use strict';
/**
 * Server only (Node): sources for space.deploys.deployFiles from a folder or a tar / tar.gz archive. Files are hashed
 * by streaming and read again a piece at a time when they are sent, so a large site never sits in memory.
 *
 * Space publishes no hidden file except under `.well-known/`, and no link or special file: a deploy holding one is
 * refused whole. These sources leave them out (and say so through onSkip) unless includeHidden is set.
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { pool } = require('./space-pieces');

async function hashFile(file) {
    const h = crypto.createHash('sha256');
    for await (const chunk of fs.createReadStream(file)) h.update(chunk);
    return h.digest('hex');
}

function reader(file) {
    return async (start, end) => {
        if (end <= start) return new Uint8Array(0);
        const fh = await fsp.open(file, 'r');
        try {
            const buf = Buffer.allocUnsafe(end - start);
            let off = 0;
            while (off < buf.length) {
                const { bytesRead } = await fh.read(buf, off, buf.length - off, start + off);
                if (!bytesRead) break;
                off += bytesRead;
            }
            return buf.subarray(0, off);
        } finally {
            await fh.close();
        }
    };
}

const hidden = (rel) => rel.split('/').some((seg, i) => seg.startsWith('.') && !(i === 0 && seg === '.well-known'));

/** Every file under `dir`, paths relative to it with '/' -> [{ path, size, sha256, read }] */
async function filesFromDirectory(dir, { includeHidden = false, onSkip = null, concurrency = 4 } = {}) {
    const root = path.resolve(dir);
    const st = await fsp.stat(root);
    if (!st.isDirectory()) throw new TypeError(`${dir} is not a folder`);
    const found = [];
    const skip = (rel, why) => { if (typeof onSkip === 'function') onSkip(rel, why); };
    async function walk(rel) {
        const entries = await fsp.readdir(rel ? path.join(root, rel) : root, { withFileTypes: true });
        entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
        for (const e of entries) {
            const r = rel ? `${rel}/${e.name}` : e.name;
            if (!includeHidden && hidden(r)) { skip(r, 'hidden'); continue; }
            if (e.isSymbolicLink()) { skip(r, 'link'); continue; }
            if (e.isDirectory()) await walk(r);
            else if (e.isFile()) found.push(r);
            else skip(r, 'special');
        }
    }
    await walk('');
    const out = new Array(found.length);
    await pool(found.map((rel, i) => async () => {
        const abs = path.join(root, ...rel.split('/'));
        const s = await fsp.stat(abs);
        out[i] = { path: rel, size: s.size, sha256: await hashFile(abs), read: reader(abs) };
    }), concurrency);
    return out;
}

/** A tar or tar.gz archive (ustar, GNU long names, pax paths) -> [{ path, data }] of its regular files. */
function readTar(input) {
    let buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
    if (buf[0] === 0x1f && buf[1] === 0x8b) buf = zlib.gunzipSync(buf);
    const files = [];
    let off = 0;
    let longName = null;
    let paxPath = null;
    const text = (h, s, e) => {
        const raw = h.subarray(s, e);
        const nul = raw.indexOf(0);
        return raw.subarray(0, nul < 0 ? raw.length : nul).toString('utf8');
    };
    while (off + 512 <= buf.length) {
        const h = buf.subarray(off, off + 512);
        if (h.every((b) => b === 0)) break;
        const name = text(h, 0, 100);
        const size = parseInt(text(h, 124, 136).trim() || '0', 8) || 0;
        const type = h[156] ? String.fromCharCode(h[156]) : '0';
        const prefix = text(h, 345, 500);
        const data = buf.subarray(off + 512, off + 512 + size);
        off += 512 + Math.ceil(size / 512) * 512;
        if (type === 'L') { longName = text(data, 0, data.length); continue; }
        if (type === 'x') { const m = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(data.toString('utf8')); paxPath = m ? m[1] : null; continue; }
        if (type === 'g') continue;
        const full = paxPath || longName || (prefix ? `${prefix}/${name}` : name);
        paxPath = null;
        longName = null;
        if (type !== '0' && type !== '7') continue;          // directories, links and devices are not files
        const p = full.replace(/^(\.\/)+/, '');
        if (!p || p.endsWith('/')) continue;
        files.push({ path: p, data });
    }
    return files;
}

/** An archive's files, with a shared top folder ("dist/…") taken off when the site's root is inside it. */
function filesFromArchive(input, { includeHidden = false, onSkip = null } = {}) {
    let files = readTar(input);
    const tops = new Set(files.map((f) => f.path.split('/')[0]));
    if (tops.size === 1 && files.every((f) => f.path.includes('/')) && files.some((f) => f.path === `${[...tops][0]}/index.html`)) {
        const top = [...tops][0];
        files = files.map((f) => ({ ...f, path: f.path.slice(top.length + 1) }));
    }
    return files.filter((f) => {
        const base = f.path.split('/').pop();
        if (!includeHidden && (hidden(f.path) || base.startsWith('._'))) { if (typeof onSkip === 'function') onSkip(f.path, 'hidden'); return false; }
        return true;
    });
}

module.exports = { filesFromDirectory, filesFromArchive, readTar, hashFile };
