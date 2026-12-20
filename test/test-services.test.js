'use strict';
/** Exercise the test service lifecycle with a Docker stub; no containers are started. Without a working Docker the
 *  script starts the services from local binaries (a shared node's check job); here it finds none and says so. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { run } = require('./helpers');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdk-test-services-'));
const trace = path.join(dir, 'docker.log');
fs.writeFileSync(path.join(dir, 'docker'), `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.DOCKER_TRACE, JSON.stringify(args) + '\\n');
if (args[0] === 'info' && process.env.DOCKER_INFO_FAIL) process.exit(1);
const st = process.env.DOCKER_STATE;
const names = () => (fs.existsSync(st) ? fs.readFileSync(st, 'utf8') : (process.env.TEST_PS ?? 'ovsdk-pg\\novsdk-pgbouncer\\novsdk-valkey')).split('\\n').filter(Boolean);
const save = (list) => fs.writeFileSync(st, list.join('\\n'));
if (args[0] === 'inspect' && args[1] !== '-f' && !names().includes(args[1])) process.exit(1);
if (args[0] === 'inspect' && args[1] === '-f' && process.env.TEST_INSPECT_FAIL) process.exit(1);
if (args[0] === 'inspect' && args[1] === '-f' && /Labels/.test(args[2]) && process.env.TEST_LABEL_FAIL) process.exit(1);
if (args[0] === 'inspect' && args[1] === '-f' && /ShmSize/.test(args[2]) && process.env.TEST_SHM_FAIL) process.exit(1);
if (args[0] === 'inspect' && args[1] === '-f' && /Labels/.test(args[2])) console.log(process.env.TEST_LABEL ?? 'shm1g-durability-off');
else if (args[0] === 'inspect' && args[1] === '-f') console.log(process.env.TEST_SHM || 1073741824);
if (args[0] === 'ps') console.log(names().join('\\n'));
if (args[0] === 'rm') { if (process.env.TEST_RM_FAIL) process.exit(1); save(names().filter((n) => !args.includes(n))); }
if (args[0] === 'run') { save([...names(), args[args.indexOf('--name') + 1]]); }
` , { mode: 0o755 });

const state = path.join(dir, 'docker.state');
function up(extra = {}) {
    fs.writeFileSync(trace, '');
    fs.rmSync(state, { force: true });
    const result = spawnSync('bash', [path.join(__dirname, '../scripts/test-services.sh'), 'up'], {
        encoding: 'utf8', env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, DOCKER_TRACE: trace, DOCKER_STATE: state, ...extra },
    });
    if (extra.EXPECT_FAIL) { assert.notEqual(result.status, 0); assert.doesNotMatch(result.stdout, /export OV_TEST_PG_URL=/); return { result, calls: fs.readFileSync(trace, 'utf8').trim().split('\n').map(JSON.parse) }; }
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /export OV_TEST_PG_URL=/);
    return fs.readFileSync(trace, 'utf8').trim().split('\n').map(JSON.parse);
}

function upLocal(extra = {}) {
    fs.writeFileSync(trace, '');
    const empty = fs.mkdtempSync(path.join(dir, 'no-bins-'));
    const result = spawnSync('bash', [path.join(__dirname, '../scripts/test-services.sh'), 'up'], {
        encoding: 'utf8',
        env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, DOCKER_TRACE: trace, OV_TEST_SERVICES_PATH: empty,
            OV_TEST_SERVICES_DIR: path.join(dir, 'services'), ...extra },
    });
    return { result, calls: fs.readFileSync(trace, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) };
}

run([
    ['without a working Docker, up starts nothing in Docker and names the local services it needs', () => {
        const { result, calls } = upLocal({ DOCKER_INFO_FAIL: '1' });
        assert.equal(result.status, 1);
        assert.match(result.stderr, /no Docker, and no local postgresql-18 pgbouncer valkey-server/);
        assert.equal(result.stdout, '');
        assert.equal(calls.some((a) => a[0] === 'run'), false);
    }],
    ['OV_TEST_SERVICES=local skips Docker even when it answers; =docker keeps it', () => {
        const local = upLocal({ OV_TEST_SERVICES: 'local' });
        assert.equal(local.result.status, 1);
        assert.deepEqual(local.calls, []);
        const docker = upLocal({ OV_TEST_SERVICES: 'docker', DOCKER_INFO_FAIL: '1' });
        assert.equal(docker.result.status, 0, docker.result.stderr);
        assert.match(docker.result.stdout, /export OV_TEST_PG_URL=postgres:\/\/ov:ovtestpw@127\.0\.0\.1:56432\/ovtest/);
    }],
    ['up preserves a reused database even when no test has an open query connection', () => {
        const calls = up();
        assert.equal(calls.some((a) => a.includes('psql') || a.includes('rm')), false);
    }],
    ['the Docker PostgreSQL runs with durability off, as the local one does (12-19: CI commits were 14x slower)', () => {
        const calls = up({ TEST_PS: '' });   // nothing running: every service starts
        const run = calls.find((a) => a[0] === 'run' && a.includes('postgres:18-alpine'));
        assert.ok(run, 'the PostgreSQL container is started');
        for (const flag of ['fsync=off', 'synchronous_commit=off', 'full_page_writes=off']) assert.ok(run.includes(flag), flag);
    }],
    ['a running container without the current settings label is replaced, and the new one has the flags and the label', () => {
        // whatever its command line says: no label (a container from before 12-19), or another settings name
        for (const label of ['', '<no value>', 'shm1g']) {
            const calls = up({ TEST_LABEL: label });
            const rm = calls.findIndex((a) => a[0] === 'rm' && a.includes('-v') && a.includes('ovsdk-pg') && a.includes('ovsdk-pgbouncer'));
            const run = calls.findIndex((a) => a[0] === 'run' && a.includes('postgres:18-alpine'));
            assert.ok(rm >= 0, `${label || 'no label'}: the stale pair is removed`);
            assert.ok(run > rm, `${label || 'no label'}: a new PostgreSQL starts after the removal`);
            for (const flag of ['fsync=off', 'synchronous_commit=off', 'full_page_writes=off', 'ovsdk.settings=shm1g-durability-off']) {
                assert.ok(calls[run].includes(flag), `${label || 'no label'}: ${flag}`);
            }
            assert.ok(calls.some((a, i) => i > rm && a[0] === 'run' && a.includes('ovsdk-pgbouncer')), `${label || 'no label'}: PgBouncer starts again`);
        }
    }],
    ['a container with today\'s label is kept, and its command line is never read', () => {
        const calls = up();
        assert.equal(calls.some((a) => a[0] === 'rm' || a[0] === 'run'), false);
        assert.equal(calls.some((a) => a.some((x) => /Config\.Cmd/.test(x))), false);
    }],
    ['each reading stands on its own: a small shm with an unreadable label, or a stale label with an unreadable shm', () => {
        const a = up({ TEST_SHM: '67108864', TEST_LABEL_FAIL: '1' });
        assert.ok(a.some((c) => c[0] === 'rm' && c.includes('ovsdk-pg')), 'small shm is replaced though the label read failed');
        const b = up({ TEST_SHM_FAIL: '1', TEST_LABEL: '' });
        assert.ok(b.some((c) => c[0] === 'rm' && c.includes('ovsdk-pg')), 'a missing label is replaced though the shm read failed');
        const c = up({ TEST_SHM_FAIL: '1' });
        assert.equal(c.some((x) => x[0] === 'rm'), false, 'today\'s label with an unreadable shm stays');
    }],
    ['an inspection that fails leaves a healthy pair alone', () => {
        const calls = up({ TEST_INSPECT_FAIL: '1' });
        assert.equal(calls.some((a) => a[0] === 'rm' || a[0] === 'run'), false);
    }],
    ['a removal that fails stops before printing the URLs of the stale pair', () => {
        const { result } = up({ TEST_LABEL: '', TEST_RM_FAIL: '1', EXPECT_FAIL: '1' });
        assert.match(result.stderr, /cannot replace the stale ovsdk-pg/);
    }],
    ['replacing a small-shm container removes its anonymous volume', () => {
        const calls = up({ TEST_SHM: '67108864' });
        const rm = calls.findIndex((a) => a[0] === 'rm' && a.includes('-v') && a.includes('ovsdk-pg') && a.includes('ovsdk-pgbouncer'));
        assert.ok(rm >= 0);
        assert.ok(calls.some((a, i) => i > rm && a[0] === 'run' && a.includes('--shm-size=1g')), 'and starts a new one with 1 GB of shm');
    }],
]);
