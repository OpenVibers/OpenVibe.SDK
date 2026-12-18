'use strict';
// sdk.speech.stream (M30 step 1): the shared live-caption client against a scripted socket —
// hello shape, URL/token from opts, cues collected + callbacked, flush resolves, errors surface.
const assert = require('node:assert/strict');
const { createSpeechClient } = require('../src/speech');

class FakeWebSocket {
    static instances = [];
    constructor(url) {
        this.url = url;
        this.sent = [];
        this.listeners = {};
        FakeWebSocket.instances.push(this);
    }
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
    send(data) { this.sent.push(data); }
    close() { this.fire('close'); }
    fire(type, ev = {}) { for (const fn of this.listeners[type] || []) fn(ev); }
    serverSend(obj) { this.fire('message', { data: JSON.stringify(obj) }); }
}

const core = { request: async () => { throw new Error('stream must not use http request'); } };

(async () => {
    const speech = createSpeechClient(core, { baseUrl: 'https://ai.example' });
    const cues = [];
    const handle = speech.stream({
        token: 'tok123', language: 'EN', engine: 'whisper', format: 'pcm16', sampleRate: 16000, segmentMs: 5000,
        webSocketImpl: FakeWebSocket, onCue: (c) => cues.push(c),
    });
    const ws = FakeWebSocket.instances[0];
    assert.equal(ws.url, 'wss://ai.example/v1/audio/stream?access_token=tok123', `url from baseUrl + token query (${ws.url})`);
    ws.fire('open');
    assert.deepStrictEqual(JSON.parse(ws.sent[0]), { type: 'hello', language: 'en', engine: 'whisper', format: 'pcm16', sampleRate: 16000, segmentMs: 5000 });
    ws.serverSend({ type: 'ready', engine: 'whisper', language: 'en', segmentMs: 5000, format: 'pcm16' });
    const ready = await handle.ready;
    assert.equal(ready.engine, 'whisper');
    handle.sendPcm(Buffer.alloc(3200));
    assert.equal(ws.sent[1].length, 3200, 'pcm bytes go out untouched');
    ws.serverSend({ type: 'cue', fromMs: 200, toMs: 700, text: 'hi there', final: true, engine: 'whisper', language: 'en' });
    assert.equal(handle.cues.length, 1);
    assert.deepStrictEqual(cues, handle.cues, 'onCue mirrors the collected cues');
    const flushed = handle.flush();
    assert.deepStrictEqual(JSON.parse(ws.sent[2]), { type: 'flush' });
    ws.serverSend({ type: 'flushed' });
    await flushed;
    ws.serverSend({ type: 'error', code: 'audio.transcribe_failed', message: 'boom' });
    assert.equal(handle.errors.length, 1);
    assert.equal(handle.errors[0].code, 'audio.transcribe_failed');
    await handle.close();
    assert.deepStrictEqual(JSON.parse(ws.sent[3]), { type: 'bye' });

    assert.throws(() => speech.stream({ webSocketImpl: FakeWebSocket }), (e) => e.code === 'speech.token_required');
    assert.throws(() => createSpeechClient(core).stream({ token: 't', webSocketImpl: FakeWebSocket }), (e) => e.code === 'speech.stream_url');
    const custom = speech.stream({ token: 't', url: 'wss://other.example/v1/audio/stream', format: 'wav', webSocketImpl: FakeWebSocket });
    const ws2 = FakeWebSocket.instances[1];
    assert.equal(ws2.url, 'wss://other.example/v1/audio/stream?access_token=t');
    ws2.fire('open');
    assert.deepStrictEqual(JSON.parse(ws2.sent[0]), { type: 'hello', format: 'wav' }, 'wav hello carries no sampleRate');
    custom.socket.close();
    console.log('speech-stream: hello/url/token, cues, flush, errors, bye');
})().catch((e) => { console.error(e); process.exit(1); });
