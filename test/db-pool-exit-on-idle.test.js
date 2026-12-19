'use strict';
// 12-18: the PostgreSQL pool lets the process exit when only idle clients remain (allowExitOnIdle). Without it every
// test file on test:pg waited out idleTimeoutMillis (30 s) after its last assertion.
const assert = require('assert');
const Module = require('module');
const path = require('path');

let seen = null;
class FakePool {
    constructor(opts) { seen = opts; }
    on() { return this; }
    query() { return Promise.resolve({ rows: [], rowCount: 0 }); }
    end() { return Promise.resolve(); }
}
const fakePg = { Pool: FakePool, types: { getTypeParser: () => (v) => v } };
const realResolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
    if (request === 'pg') return 'fake-pg';
    return realResolve.call(this, request, ...rest);
};
require.cache['fake-pg'] = { id: 'fake-pg', filename: 'fake-pg', loaded: true, exports: fakePg };

const { createDb } = require(path.join(__dirname, '..', 'src', 'db'));
const db = createDb({ url: 'postgres://u@127.0.0.1:1/x', service: 'pool-exit-test' });
assert.ok(seen, 'the PostgreSQL adapter built a pool');
assert.strictEqual(seen.allowExitOnIdle, true, 'idle clients must not keep the process alive');
assert.strictEqual(seen.idleTimeoutMillis, 30000, 'a server still keeps idle clients 30 s');
Module._resolveFilename = realResolve;
if (db && typeof db.close === 'function') Promise.resolve(db.close()).catch(() => {});
console.log('db pool exit on idle: ok');
