'use strict';
/** Media files: multipart shape, credentials, acting user, 404s, public URL helpers. */
const assert = require('node:assert/strict');
const { stubServer, send, run } = require('./helpers');
const { createClient } = require('../src/core');
const { createMediaClient, mediaUrls } = require('../src/media');

/** Split a multipart body into { name, filename, contentType, value } parts. */
function parseMultipart(body, contentType) {
    const boundary = contentType.match(/boundary=(?:"([^"]+)"|([^;]+))/i);
    assert.ok(boundary, 'multipart boundary in Content-Type');
    const b = boundary[1] || boundary[2];
    const text = body.toString('latin1');
    assert.ok(text.trimEnd().endsWith(`--${b}--`), 'closing boundary');
    return text.split(`--${b}`).slice(1, -1).map((chunk) => {
        const [head, ...rest] = chunk.replace(/^\r\n/, '').split('\r\n\r\n');
        const value = rest.join('\r\n\r\n').replace(/\r\n$/, '');
        const disp = head.match(/content-disposition: form-data; name="([^"]+)"(?:; filename="([^"]*)")?/i);
        const type = head.match(/content-type: ([^\r\n]+)/i);
        return { name: disp[1], filename: disp[2], contentType: type && type[1], value };
    });
}

run([
    ['upload sends one multipart `file` part with filename and type, and the app key', async () => {
        const srv = await stubServer((req, res) => send(res, 201, { key: '0123456789ab-hello.txt', app_id: 'demo', url: '/f/0123456789ab-hello.txt', size: 11, mime: 'text/plain' }));
        const media = createMediaClient(createClient({ baseUrls: { media: srv.url } }), { app: 'demo', apiKey: 'app-key-1', publicOrigin: 'https://media.example' });
        const out = await media.files.upload(Buffer.from('hello world'), { filename: 'hello.txt', contentType: 'text/plain', userId: 7 });
        const r = srv.requests[0];
        assert.equal(r.method, 'POST');
        assert.equal(r.url, '/api/v1/demo/files');
        assert.equal(r.headers.authorization, 'Bearer app-key-1');
        assert.match(r.headers['content-type'], /^multipart\/form-data; boundary=/);
        const parts = parseMultipart(r.body, r.headers['content-type']);
        assert.deepEqual(parts.map((p) => p.name), ['user_id', 'file']);
        assert.equal(parts[0].value, '7');
        assert.equal(parts[1].filename, 'hello.txt');
        assert.equal(parts[1].contentType, 'text/plain');
        assert.equal(parts[1].value, 'hello world');
        assert.equal(out.public_url, 'https://media.example/f/0123456789ab-hello.txt');
        await srv.close();
    }],

    ['a Blob/File keeps its own name and type; strings and typed arrays work', async () => {
        const srv = await stubServer((req, res) => send(res, 201, { key: 'k', url: '/f/k' }));
        const media = createMediaClient(createClient({ baseUrls: { media: srv.url }, token: 'svc-token' }), { app: 'live' });
        await media.upload(new File([new Uint8Array([1, 2, 3])], 'clip.bin', { type: 'application/octet-stream' }));
        await media.upload('plain text');
        await media.upload(new Uint8Array([104, 105]), { filename: 'hi.txt' });
        const [a, b, c] = srv.requests.map((r) => parseMultipart(r.body, r.headers['content-type']).find((p) => p.name === 'file'));
        assert.equal(a.filename, 'clip.bin');
        assert.equal(a.contentType, 'application/octet-stream');
        assert.equal(Buffer.from(a.value, 'latin1').toString('hex'), '010203');
        assert.equal(b.filename, 'file');
        assert.equal(b.value, 'plain text');
        assert.equal(c.filename, 'hi.txt');
        assert.equal(srv.requests[0].headers.authorization, 'Bearer svc-token', 'the client token (service token) when there is no app key');
        await assert.rejects(media.upload({ not: 'a file' }), TypeError);
        await srv.close();
    }],

    ['upload retries a transient failure (content-addressed keys dedupe)', async () => {
        const srv = await stubServer((req, res, _b, n) => (n === 1 ? send(res, 503, '') : send(res, 200, { key: 'k', url: '/f/k', deduplicated: true })));
        const media = createMediaClient(createClient({ baseUrls: { media: srv.url }, retryDelayMs: 5 }), { app: 'live', apiKey: 'k' });
        assert.equal((await media.upload('x')).deduplicated, true);
        assert.equal(srv.requests.length, 2);
        assert.equal(parseMultipart(srv.requests[1].body, srv.requests[1].headers['content-type']).find((p) => p.name === 'file').value, 'x');
        await srv.close();
    }],

    ['X-OV-User-Id names the acting user; list/get/delete', async () => {
        const srv = await stubServer((req, res) => {
            if (req.method === 'GET' && req.url.startsWith('/api/v1/live/files?')) return send(res, 200, { files: [{ key: 'a', url: '/f/a' }], used_bytes: 1, quota_bytes: 0, limit: 100, offset: 0 });
            if (req.url.endsWith('/missing')) return send(res, 404, { error: 'File not found' });
            if (req.method === 'GET') return send(res, 200, { key: 'a', url: '/f/a' });
            return send(res, 200, { message: 'File deleted' });
        });
        const media = createMediaClient(createClient({ baseUrls: { media: srv.url } }), { app: 'live', apiKey: 'k', actingUserId: 12 });
        const list = await media.files.list({ limit: 100 });
        assert.equal(list.files[0].public_url, 'https://openvibe.media/f/a');
        assert.equal(srv.requests[0].headers['x-ov-user-id'], '12');
        assert.equal((await media.files.get('a')).key, 'a');
        assert.equal(await media.files.get('missing'), null);
        assert.equal(await media.files.delete('a', { actingUserId: 99 }), true);
        assert.equal(srv.requests.at(-1).headers['x-ov-user-id'], '99');
        assert.equal(await media.files.delete('missing'), false);
        const all = [];
        for await (const f of media.files.iterate()) all.push(f.key);
        assert.deepEqual(all, ['a']);
        await srv.close();
    }],

    ['recordings client: get by id/key, put, close, clip by recording time, time conversions', async () => {
        const requests = [];
        const recording = { id: 'med_01K5RECORDING0000000000001', key: 'stream:2795', state: 'open', duration_ms: 17500, duration_seconds: 18,
            vod_id: 41, parts: [
                { seq: 1, vod_id: 41, start_ms: 0, duration_ms: 10500, gap_before_ms: 0, stream_offset_ms: 0 },
                { seq: 2, vod_id: 42, start_ms: 10500, duration_ms: 7000, gap_before_ms: 4000, stream_offset_ms: 709000 },
            ] };
        const srv = await stubServer((req, res, body) => {
            requests.push({ method: req.method, url: req.url, auth: req.headers.authorization, userId: req.headers['x-ov-user-id'], body: body.toString() });
            const url = req.url;
            if (req.method === 'GET' && url === '/api/v1/live/recordings/object/med_01K5RECORDING0000000000001') return send(res, 200, recording);
            if (req.method === 'GET' && url === '/api/v1/live/recordings/stream%3A2795') return send(res, 200, recording);
            if (req.method === 'GET' && url === '/api/v1/live/recordings/missing') return send(res, 404, { error: 'Recording not found' });
            if (req.method === 'PUT' && url === '/api/v1/live/recordings/stream%3A2795') return send(res, 200, recording);
            if (req.method === 'PUT' && url === '/api/v1/live/recordings/one') return send(res, 200, { recording: null });
            if (req.method === 'POST' && url === '/api/v1/live/recordings/stream%3A2795/close') return send(res, 200, { ...recording, state: 'closed' });
            if (req.method === 'POST' && url === '/api/v1/live/clips') return send(res, 201, { id: 77, status: 'processing', job_id: 'mjob_1', recording_id: recording.id, time_base: 'recording' });
            return send(res, 404, { error: 'nope' });
        });
        const media = createMediaClient(createClient({ baseUrls: { media: srv.url } }), { app: 'live', apiKey: 'app-key' });
        assert.deepEqual(await media.recordings.get(recording.id), recording);
        assert.deepEqual(await media.recordings.get({ key: 'stream:2795' }), recording);
        assert.deepEqual(await media.recordings.get('stream:2795'), recording);
        assert.strictEqual(await media.recordings.get({ key: 'missing' }), null);
        assert.strictEqual(await media.recordings.put('one', { parts: [{ vod_id: 41 }] }), null);
        assert.deepEqual(await media.recordings.put('stream:2795', { parts: [{ vod_id: 41 }, { vod_id: 42, gap_before_ms: 4000, stream_offset_ms: 709000 }], title: 'BIRD DRAMA' }), recording);
        assert.strictEqual(JSON.parse(requests.find((r) => r.method === 'PUT' && r.url.endsWith('stream%3A2795')).body).parts.length, 2);
        assert.strictEqual((await media.recordings.close('stream:2795')).state, 'closed');
        assert.strictEqual(await media.recordings.close('nope'), null);
        // By recording id: close and clip resolve the recording's key / first part vod_id first.
        assert.strictEqual((await media.recordings.close(recording.id)).state, 'closed');
        const clip = await media.recordings.clip(recording.id, { startMs: 9000, endMs: 13000, title: 'Across the join' });
        assert.strictEqual(clip.id, 77);
        const clipBody = JSON.parse(requests.filter((r) => r.method === 'POST' && r.url === '/api/v1/live/clips').at(-1).body);
        assert.deepEqual(clipBody, { vod_id: 41, recording_time: 1, start_s: 9, end_s: 13, title: 'Across the join' });
        // `start`/`end` are seconds and produce the same request.
        assert.strictEqual((await media.recordings.clip('stream:2795', { start: 9, end: 13 })).id, 77);
        const clipSeconds = JSON.parse(requests.filter((r) => r.method === 'POST' && r.url === '/api/v1/live/clips').at(-1).body);
        assert.deepEqual([clipSeconds.start_s, clipSeconds.end_s], [9, 13]);
        await assert.rejects(media.recordings.clip('stream:2795', { startMs: 5, endMs: 5 }), TypeError);
        await assert.rejects(media.recordings.clip('stream:2795', { startMs: 0, endMs: 1000, materialize: true }), TypeError);
        // The joined recording boundary is enforced before the POST (Media would silently trim a longer end).
        const postsBeforeBoundary = requests.filter((r) => r.method === 'POST' && r.url === '/api/v1/live/clips').length;
        await assert.rejects(media.recordings.clip('stream:2795', { startMs: 0, endMs: 17501 }), TypeError);
        await assert.rejects(media.recordings.clip('stream:2795', { start: 0, end: 18 }), TypeError);
        await media.recordings.clip('stream:2795', { startMs: 0, endMs: 17500 });
        assert.strictEqual(requests.filter((r) => r.method === 'POST' && r.url === '/api/v1/live/clips').length, postsBeforeBoundary + 1, 'an exact end boundary is allowed');
        // App-authority put/close reject an explicit acting user (never silently escalate it) and never send it.
        await assert.rejects(media.recordings.put('stream:2795', { parts: [{ vod_id: 41 }, { vod_id: 42 }] }, { actingUserId: 12 }), TypeError);
        await assert.rejects(media.recordings.close('stream:2795', { actingUserId: 12 }), TypeError);
        // clip uses the same per-call acting user for the recording lookup and the POST.
        requests.length = 0;
        await media.recordings.clip('stream:2795', { startMs: 1000, endMs: 2000, actingUserId: 33 });
        assert.deepEqual(requests.map((r) => [r.method, r.url, r.userId]), [
            ['GET', '/api/v1/live/recordings/stream%3A2795', '33'],
            ['POST', '/api/v1/live/clips', '33'],
        ]);
        // An explicitly configured acting user is rejected too when put/close opts carry one (even undefined/null);
        // malformed acting ids never silently become empty headers (app authority) or drop the configured user.
        const withActing = createMediaClient(createClient({ baseUrls: { media: srv.url } }), { app: 'live', apiKey: 'app-key', actingUserId: 5 });
        await assert.rejects(withActing.recordings.put('stream:2795', { parts: [{ vod_id: 41 }, { vod_id: 42 }] }, { actingUserId: 5 }), TypeError);
        await assert.rejects(withActing.recordings.put('stream:2795', { parts: [{ vod_id: 41 }, { vod_id: 42 }] }, { actingUserId: undefined }), TypeError);
        await assert.rejects(withActing.recordings.close('stream:2795', { actingUserId: null }), TypeError);
        // null/undefined per-call options keep the configured actor (an app-scoped client makes app calls instead).
        requests.length = 0;
        await withActing.recordings.get('stream:2795', { actingUserId: null });
        await withActing.recordings.clip('stream:2795', { startMs: 1000, endMs: 2000, actingUserId: null, userId: 5 });
        assert.deepEqual(requests.map((r) => [r.method, r.url, r.userId]), [
            ['GET', '/api/v1/live/recordings/stream%3A2795', '5'],
            ['GET', '/api/v1/live/recordings/stream%3A2795', '5'],
            ['POST', '/api/v1/live/clips', '5'],
        ], 'null per-call identity preserves the configured acting user');
        await assert.rejects(withActing.recordings.clip('stream:2795', { startMs: 1000, endMs: 2000, actingUserId: null, userId: 9 }), TypeError);
        await assert.rejects(withActing.files.delete('a', { actingUserId: '' }), TypeError);
        await assert.rejects(withActing.files.delete('a', { actingUserId: 'abc' }), TypeError);
        await assert.rejects(withActing.files.delete('a', { actingUserId: 0 }), TypeError);
        await assert.rejects(withActing.files.delete('a', { actingUserId: 1.5 }), TypeError);
        assert.throws(() => createMediaClient(createClient({ baseUrls: { media: srv.url } }), { app: 'live', apiKey: 'k', actingUserId: -1 }), TypeError);
        // An explicit acting user is bound to clip attribution: a different body user_id is refused, a matching one sent.
        await assert.rejects(withActing.recordings.clip('stream:2795', { startMs: 1000, endMs: 2000, userId: 9 }), TypeError);
        await withActing.recordings.clip('stream:2795', { startMs: 1000, endMs: 2000, userId: 5 });
        const attributed = JSON.parse(requests.filter((r) => r.method === 'POST' && r.url === '/api/v1/live/clips').at(-1).body);
        assert.strictEqual(attributed.user_id, 5, 'clip attribution uses the validated acting user');
        // A per-call acting user keeps its validated id and binds attribution the same way.
        await assert.rejects(media.recordings.clip('stream:2795', { startMs: 1000, endMs: 2000, actingUserId: 33, userId: 7 }), TypeError);
        await media.recordings.clip('stream:2795', { startMs: 1000, endMs: 2000, actingUserId: 33, userId: 33 });
        assert.deepStrictEqual(requests.slice(-2).map((r) => [r.method, r.url, r.userId]), [
            ['GET', '/api/v1/live/recordings/stream%3A2795', '33'],
            ['POST', '/api/v1/live/clips', '33'],
        ], 'per-call identity and attribution stay bound');
        // Time conversions use half-open parts: both directions agree at the boundary, and a 4 s gap is null.
        const parts = recording.parts;
        assert.strictEqual(media.recordings.toRecordingTime(parts, 2500), 2500);
        assert.strictEqual(media.recordings.toRecordingTime(parts, 5000), 5000);
        assert.strictEqual(media.recordings.toRecordingTime(parts, 10500), null, '10500 recording ms is the gap, not part 2');
        assert.strictEqual(media.recordings.toRecordingTime(parts, 11000), null);
        assert.strictEqual(media.recordings.toStreamTime(parts, 11000), 709500);
        assert.strictEqual(media.recordings.toRecordingTime(parts, 709500), 11000);
        assert.strictEqual(media.recordings.toRecordingTime(parts, 0), 0);
        assert.strictEqual(media.recordings.toStreamTime(parts, 0), 0);
        // Part [0, 10500) maps to recording time starting at 0; part 2 starts at recording 10500, stream 709000.
        assert.strictEqual(media.recordings.toStreamTime(parts, 10500), 709000);
        assert.strictEqual(media.recordings.toRecordingTime(parts, 709000), 10500);
        assert.strictEqual(media.recordings.toStreamTime(parts, 17500), null, 'end is exclusive');
        assert.strictEqual(media.recordings.toRecordingTime(parts, 716000), null, 'end is exclusive');
        assert.strictEqual(media.recordings.toRecordingTime(parts, -1), null);
        assert.strictEqual(media.recordings.toStreamTime(parts, -1), null);
        assert.strictEqual(media.recordings.toRecordingTime(parts, NaN), null);
        assert.strictEqual(media.recordings.toStreamTime(parts, NaN), null);
        assert.strictEqual(media.recordings.toRecordingTime(parts, null), null);
        assert.strictEqual(media.recordings.toStreamTime(parts, null), null);
        assert.strictEqual(media.recordings.toRecordingTime([{ start_ms: 0, duration_ms: 1000, stream_offset_ms: null }], 500), null);
        assert.strictEqual(media.recordings.toStreamTime([{ start_ms: 0, duration_ms: 1000, stream_offset_ms: null }], 500), null);
        assert.strictEqual(media.recordings.toRecordingTime([{ start_ms: 0, duration_ms: 1000, stream_offset_ms: 0 }], 500), 500);
        const secondsParts = [{ start_sec: 0, duration_sec: 10.5, stream_offset_sec: 0 }, { start_sec: 10.5, duration_sec: 7, stream_offset_sec: 709 }];
        assert.strictEqual(media.recordings.toRecordingTime(secondsParts, 709500), 11000);
        assert.strictEqual(media.recordings.toStreamTime(secondsParts, 11000), 709500);
        assert.strictEqual(media.recordings.toRecordingTime(secondsParts, 10500), null);
        await srv.close();
    }],

    ['public URL helpers', async () => {
        const u = mediaUrls();
        assert.equal(u.file('abc-x y.png'), 'https://openvibe.media/f/abc-x%20y.png');
        assert.equal(u.vod(12), 'https://openvibe.media/v/12');
        assert.equal(u.clip('c1'), 'https://openvibe.media/c/c1');
        assert.equal(u.thumbnail('t.jpg'), 'https://openvibe.media/t/t.jpg');
        assert.equal(u.paste('Ab12'), 'https://openvibe.media/p/Ab12');
        assert.equal(u.pasteRaw('Ab12'), 'https://openvibe.media/p/Ab12/raw');
        assert.equal(u.pasteScreenshot('Ab12'), 'https://openvibe.media/p/Ab12/screenshot');
        assert.equal(u.vodTranscript(3), 'https://openvibe.media/v/3/transcript.json');
        assert.equal(u.liveFrame('@ana', { width: 320 }), 'https://openvibe.media/live/%40ana/frame.jpg?w=320');
        assert.equal(u.liveTranscript('whip', { limit: 5, app: 'live' }), 'https://openvibe.media/live/whip/transcript.json?limit=5&app=live');
        assert.equal(mediaUrls('http://127.0.0.1:4100/').absolute('/f/k'), 'http://127.0.0.1:4100/f/k');
        assert.equal(u.absolute('https://cdn.example/x'), 'https://cdn.example/x');
        assert.throws(() => createMediaClient(createClient(), {}), TypeError);
    }],
]);
