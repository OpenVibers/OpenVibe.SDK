'use strict';
const assert = require('node:assert/strict');
const { performance } = require('node:perf_hooks');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { run } = require('./helpers');
const { createDb } = require('../src/db');
const { createTestDb, pgAvailable } = require('../src/testing');
const { createServiceOutbox, createPgInbox, inboxSchema, outboxSchema } = require('../src/events');

const DAY = 86400000, RETAIN = 400 * DAY;
const N = 200000;
const quiet = { warn() {}, log() {} };
const fakeOut = (db, over = {}) => createServiceOutbox({ db, source: 'fixture', eventsUrl: 'http://127.0.0.1:9',
    clientSecret: 'synthetic-only', autoDiscover: false, pruneAfterMs: false,
    fetch: async () => { throw new Error('no network in receipt tests'); }, log: quiet, ...over });
const dbNow = (db) => db.value("SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint AS ms");
const seedOld = (db, n, at) => db.exec(`INSERT INTO idempotency_receipts (consumer,event_id,processed_at)
    SELECT 'fixture','old-'||i,$2 FROM generate_series(1,$1::integer) i`, [n, at]);
const seen = (db, id) => createPgInbox(db).seen('fixture', id);

async function checkLarge(db, label, size=N) {
    const now = await dbNow(db);
    await seedOld(db, size, now - RETAIN - DAY);
    await db.exec("INSERT INTO idempotency_receipts VALUES ('fixture','inside',$1)", [now - RETAIN + DAY]);
    const counts = [], gaps = [], timings = [];
    let lastEnd;
    // Real statements against the database; observe the independent commits and pause.
    const wrapped = new Proxy(db, { get(target, k) {
        if (k === 'exec') return async (q, values) => {
            if (!/DELETE FROM idempotency_receipts/.test(q)) return target.exec(q, values);
            const started = performance.now();
            if (lastEnd !== undefined) gaps.push(started - lastEnd);
            assert.equal(target.inTransaction(), false, 'one autocommit per batch');
            assert.equal(values[1], 2000);
            const n = await target.exec(q, values);
            timings.push(performance.now() - started);
            lastEnd = performance.now(); counts.push(n);
            return n;
        };
        const v = target[k]; return typeof v === 'function' ? v.bind(target) : v;
    } });
    // A wildly wrong process clock must not age a fresh receipt.
    const originalNow = Date.now;
    try {
        Date.now = () => now - 1000 * DAY;
        await createPgInbox(db).once('fixture','fresh',async () => 'ok');
    } finally { Date.now = originalNow; }
    const out = fakeOut(wrapped, { now: () => now + 1000 * DAY });
    try {
        Date.now = () => now + 1000 * DAY;
        assert.equal(await out.pruneReceipts(), size);
    } finally { Date.now = originalNow; }
    const steps = size/2000;
    assert.equal(counts.length, steps+1); // full steps and a final empty step
    assert.ok(counts.slice(0,steps).every(n => n === 2000));
    assert.equal(counts[steps], 0);
    assert.ok(gaps.every(ms => ms >= 90), 'at least the 100ms scheduled pause (timer rounding)');
    assert.equal(await db.value('SELECT count(*) FROM idempotency_receipts'), 2);
    assert.equal(await seen(db, 'inside'), true);
    assert.equal(await seen(db, 'fresh'), true);
    let runs = 0;
    assert.deepEqual(await createPgInbox(db).once('fixture','inside',async () => { runs++; }), { duplicate:true });
    assert.equal(runs, 0, 'inside the retention window delivery is still deduplicated');
    const sorted = timings.slice().sort((a,b)=>a-b);
    console.log(`${label}: ${size} old rows in ${counts.length} statements; SQL ms median=${sorted[Math.floor(sorted.length/2)].toFixed(2)} p95=${sorted[Math.floor(sorted.length*.95)].toFixed(2)} max=${sorted.at(-1).toFixed(2)}; min gap=${Math.min(...gaps).toFixed(2)}ms`);
}
async function basic(db) {
    const now = await dbNow(db);
    await seedOld(db, 3, now - RETAIN - DAY);
    // Freeze only the captured DB cutoff, exactly at the database's current time.
    // The SQL uses a strict < comparison: equal to cutoff and 1ms younger cannot go.
    await db.exec("INSERT INTO idempotency_receipts VALUES ('fixture','equal',$1),('fixture','younger',$2),('fixture','older',$3)", [now-RETAIN, now-RETAIN+1, now-RETAIN-1]);
    const wrapped = new Proxy(db, { get(target,k) {
        if (k==='value') return async (q,args) => /clock_timestamp\(\)/.test(q) ? now : target.value(q,args);
        const v=target[k]; return typeof v==='function' ? v.bind(target) : v;
    } });
    assert.equal(await fakeOut(wrapped).pruneReceipts(), 4);
    assert.equal(await seen(db, 'equal'), true);
    assert.equal(await seen(db, 'younger'), true);
    assert.equal(await seen(db, 'older'), false);
    await seedOld(db, 1, now - RETAIN - DAY);
    assert.equal(await fakeOut(wrapped, { receiptPruneAfterMs: false }).pruneReceipts(), 0);
    assert.equal(await fakeOut(wrapped, { source: 'events' }).pruneReceipts(), 0);
    assert.equal(await fakeOut(wrapped, { receiptPruneAfterMs: 500*DAY }).pruneReceipts(), 0);
    assert.throws(() => fakeOut(wrapped, { receiptPruneAfterMs: RETAIN-1 }), /receiptPruneAfterMs/);
    const prior = process.env.FIXTURE_DRILL, nodeEnv = process.env.NODE_ENV;
    const timers = [], callbacks = new Map(), st = global.setTimeout, si = global.setInterval;
    try {
        global.setTimeout = (fn,ms) => { timers.push(ms); callbacks.set(ms,fn); return { unref() {} }; };
        global.setInterval = (fn,ms) => { timers.push(ms); return { unref() {} }; };
        process.env.NODE_ENV='test';
        const test = fakeOut(wrapped); test.start(); await test.stop();
        assert.ok(!timers.includes(60000) && !timers.includes(6*3600000));
        process.env.NODE_ENV='production'; process.env.FIXTURE_DRILL='1';
        const drill = fakeOut(wrapped); drill.start(); await drill.stop();
        assert.equal(await drill.pruneReceipts(),0);
        assert.ok(!timers.includes(60000) && !timers.includes(6*3600000));
        delete process.env.FIXTURE_DRILL;
        const active = fakeOut(wrapped, { pruneAfterMs:1000, now:()=>now }); active.start(); await active.stop();
        assert.ok(timers.includes(60000) && timers.includes(6*3600000));
        assert.equal(await seen(db, 'old-1'), true);
        // Invoke the actual scheduled callback after restoring the clock/timers. Outbox
        // start was inert above; no provider is called. It handles both old sent and inbox rows.
        global.setTimeout=st; global.setInterval=si;
        await db.exec("INSERT INTO event_outbox(event_id,envelope,created_at,sent_at) VALUES ('sent-fixture','{}',0,1)");
        await callbacks.get(60000)();
        assert.equal(await seen(db,'old-1'),false);
        assert.equal(await db.value('SELECT count(*) FROM event_outbox'),0);
    } finally {
        global.setTimeout=st; global.setInterval=si;
        if (prior===undefined) delete process.env.FIXTURE_DRILL; else process.env.FIXTURE_DRILL=prior;
        if (nodeEnv===undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV=nodeEnv;
    }
}
async function noIndexAndEvents() {
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'sdk-receipt-events-'));
    fs.writeFileSync(path.join(dir,'0001_inbox.sql'),`-- phase: expand
CREATE TABLE idempotency_receipts(consumer text NOT NULL,event_id text NOT NULL,processed_at bigint NOT NULL,PRIMARY KEY(consumer,event_id));
`);
    const db=createDb({pglite:true,service:'events-migrate',log:quiet});
    try {
        await db.migrate({dir,log:quiet});
        assert.equal(await db.value("SELECT count(*) FROM pg_indexes WHERE tablename='idempotency_receipts' AND indexdef LIKE '%(processed_at)'"),0,'Events owner migration does not alter its index');
        await seedOld(db,1,await dbNow(db)-500*DAY);
        assert.equal(await fakeOut(db).pruneReceipts(),0,'unindexed legacy inbox waits for owner migration');
        assert.equal(await fakeOut(db,{source:'events'}).pruneReceipts(),0);
        assert.equal(await seen(db,'old-1'),true);
    } finally { await db.close(); fs.rmSync(dir,{recursive:true,force:true}); }
}
function runWorker(url) {
    // The child only opens the synthetic test schema assigned by createTestDb.
    return new Promise((resolve,reject) => {
        const child=spawn(process.execPath,[__filename,'--receipt-worker'],{env:{...process.env,RECEIPT_FIXTURE_URL:url},stdio:['ignore','pipe','pipe']});
        let output='', errors='';
        child.stdout.on('data', b=>{output+=b}); child.stderr.on('data', b=>{errors+=b});
        child.on('error',reject);
        child.on('close', code=>code===0 ? resolve(Number(output.trim())) : reject(new Error('receipt worker failed: '+errors)));
    });
}
async function indexTest(store) {
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'sdk-receipt-index-'));
    fs.writeFileSync(path.join(dir,'0001_inbox.sql'),`-- phase: expand
CREATE TABLE idempotency_receipts(consumer text NOT NULL,event_id text NOT NULL,processed_at bigint NOT NULL,PRIMARY KEY(consumer,event_id));
`);
    let tdb;
    try {
        tdb=await createTestDb({store,service:'sdk-receipt-index',migrations:dir,seedKey:'receipt-index-owner-v1'});
        const db=tdb.db;
        assert.equal(await db.value("SELECT count(*) FROM pg_indexes WHERE tablename='idempotency_receipts' AND indexdef LIKE '%(processed_at)' AND schemaname=current_schema()"),1,'existing table receives index during owner migration');
        await seedOld(db,100,await dbNow(db)-500*DAY);
        assert.equal(await fakeOut(db).pruneReceipts(),100,'DML-only runtime can sweep the migrated table');
    } finally { if(tdb) await tdb.close(); fs.rmSync(dir,{recursive:true,force:true}); }
}
async function withDb(store,fn) {
    const tdb=await createTestDb({store,service:'sdk-receipts',seedKey:inboxSchema()+outboxSchema(),seed:db=>db.query(inboxSchema()+'\n'+outboxSchema())});
    try { await fn(tdb); } finally { await tdb.close(); }
}
if (process.argv.includes('--receipt-worker')) {
    (async()=>{const db=createDb({url:process.env.RECEIPT_FIXTURE_URL,log:quiet});
        try { console.log(await fakeOut(db).pruneReceipts()); } finally { await db.close(); }
    })().catch(err=>{console.error(err);process.exitCode=1});
} else if (process.argv.includes('--receipt-benchmark')) {
    // Optional larger native-PG sample. No production connection; createTestDb supplies
    // a disposable owner/schema and a DML role as in the integration tests.
    (async () => {
        const size=5000000;
        const tdb=await createTestDb({store:'pg',service:'sdk-receipt-bench',seed:async db=>{
            await db.query(inboxSchema());
            const old=await dbNow(db)-500*DAY;
            // Seed in short commits too; the test-role statement budget remains intact.
            for(let first=1;first<=size;first+=250000)
                await db.exec(`INSERT INTO idempotency_receipts (consumer,event_id,processed_at)
                    SELECT 'fixture','old-'||i,$3 FROM generate_series($1::integer,$2::integer) i`,
                    [first,Math.min(size,first+249999),old]);
            await db.query('ANALYZE idempotency_receipts');
        }});
        try {
            const db=tdb.db, durations=[];
            let out;
            const wrapped=new Proxy(db,{get(target,k){
                if(k==='exec') return async(q,values)=>{
                    if(!/DELETE FROM idempotency_receipts/.test(q))return target.exec(q,values);
                    if(!durations.length){
                        const rows=await target.many('EXPLAIN (COSTS OFF) '+q,values);
                        const plan=rows.map(r=>Object.values(r)[0]).join('\n');
                        console.log(plan);
                        assert.match(plan,/idempotency_receipts_processed_at/);
                    }
                    const start=performance.now(),n=await target.exec(q,values);
                    assert.equal(n,2000); durations.push(performance.now()-start);
                    if(durations.length===10) void out.stop(); // stop the normal pass after ten real batches
                    return n;
                };
                const v=target[k];return typeof v==='function'?v.bind(target):v;
            }});
            out=fakeOut(wrapped);
            assert.equal(await out.pruneReceipts(),20000);
            assert.equal(await db.value('SELECT count(*) FROM idempotency_receipts'),size-20000);
            console.log('postgresql 5M indexed sample: 10 x 2000 rows; SQL ms '+durations.map(n=>n.toFixed(2)).join(', '));
        } finally {await tdb.close();}
    })().catch(err=>{console.error(err);process.exitCode=1});
} else {
    const tests=process.env.OV_RECEIPT_PG_ONLY === '1' ? [] : [
        ['pglite: the 400-day boundary, opt-outs, and test/drill scheduling',()=>withDb('pglite',({db})=>basic(db))],
        ['pglite: legacy owner migration provides the age index',()=>indexTest('pglite')],
        ['pglite: Events migration unchanged, missing index defers cleanup',noIndexAndEvents],
        ['pglite: 20,000 old receipts, bounded steps and pauses',()=>withDb('pglite',({db})=>checkLarge(db,'pglite',20000))],
    ];
    if (pgAvailable()) tests.push(
        ['PostgreSQL: legacy owner migration provides index to DML role',()=>indexTest('pg')],
        ['PostgreSQL: 200,000 old receipts, bounded steps and pauses',()=>withDb('pg',({db})=>checkLarge(db,'postgresql'))],
        ['PostgreSQL: two independent processes prune concurrently',()=>withDb('pg',async({db,url})=>{
            await seedOld(db,N,await dbNow(db)-RETAIN-DAY);
            const rows=await Promise.all([runWorker(url),runWorker(url)]);
            assert.equal(rows[0]+rows[1],N);
            assert.ok(rows.every(n=>n>0),'both independent cleaners shared the work');
            assert.equal(await db.value('SELECT count(*) FROM idempotency_receipts'),0);
            console.log('postgresql parallel: '+rows.join(' + ')+' rows');
        })],
    ); else console.log('receipt PostgreSQL: skipped (OV_TEST_PG_URL and OV_TEST_PG_DIRECT_URL not set)');
    run(tests);
}
