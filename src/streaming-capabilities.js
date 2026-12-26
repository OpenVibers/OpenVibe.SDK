'use strict';

const { OpenVibeError } = require('./core/errors');

const SERVICE_NAME = /^[a-z][a-z0-9-]{1,40}$/;
const KIND_NAME = /^[a-z][a-z0-9-]{1,23}$/;
const CODEC_NAME = /^[a-z0-9][a-z0-9.+-]{0,31}$/;
const ENDPOINT_URL = /^(?:https|wss|rtmp|rtmps|srt|rtsp|rtsps):\/\/(?:[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?|\[[0-9A-Fa-f:.]+\])(?::[0-9]{1,5})?(?:\/(?:[A-Za-z0-9._~!$&'()*+,;=:@/-]|%[A-Fa-f0-9]{2})*)?$/;
const LATENCY_CLASSES = new Set(['realtime', 'low', 'standard']);
// Kind-specific endpoint schemes from contracts/streaming/capabilities.v1.json.
const KIND_SCHEMES = {
    whip: ['https'],
    webrtc: ['https', 'wss'],
    rtmp: ['rtmp', 'rtmps'],
    srt: ['srt'],
    rtsp: ['rtsp', 'rtsps'],
    'hls-pull': ['https'],
    jsmpeg: ['https', 'wss'],
};

const record = (value) => !!value && typeof value === 'object' && !Array.isArray(value);

function exact(value, required, optional = []) {
    if (!record(value)) return false;
    const allowed = new Set([...required, ...optional]);
    return required.every((key) => Object.hasOwn(value, key))
        && Object.keys(value).every((key) => allowed.has(key));
}
function invalid(response, what) {
    throw new OpenVibeError({
        code: 'sdk.bad_response',
        message: `Streaming service returned an invalid ${what}`,
        status: response && response.status,
        requestId: response && response.requestId,
        traceId: response && response.traceId,
    });
}
function typeOf(response) {
    return String((response.headers && response.headers.get && response.headers.get('content-type')) || '').split(';')[0].trim().toLowerCase();
}
function readJson(response, what) {
    if (!response || response.status !== 200 || typeOf(response) !== 'application/json' || !record(response.data)) invalid(response, what);
    return response.data;
}
function validCodecs(value) {
    return Array.isArray(value) && value.length <= 16
        && value.every((codec) => typeof codec === 'string' && CODEC_NAME.test(codec));
}
function validEndpoint(kind, url) {
    if (typeof url !== 'string' || url.length < 10 || url.length > 2048 || !ENDPOINT_URL.test(url)) return false;
    const schemes = Object.hasOwn(KIND_SCHEMES, kind) ? KIND_SCHEMES[kind] : null;
    return !schemes || schemes.includes(url.slice(0, url.indexOf(':')));
}
function validIngestItem(item) {
    return exact(item, ['kind'], ['codecs', 'url', 'enabled'])
        && typeof item.kind === 'string' && KIND_NAME.test(item.kind)
        && (!Object.hasOwn(item, 'codecs') || validCodecs(item.codecs))
        && (!Object.hasOwn(item, 'url') || validEndpoint(item.kind, item.url))
        && (!Object.hasOwn(item, 'enabled') || typeof item.enabled === 'boolean');
}
function validEgressItem(item) {
    return exact(item, ['tech'], ['codecs', 'latency_class', 'enabled'])
        && typeof item.tech === 'string' && KIND_NAME.test(item.tech)
        && (!Object.hasOwn(item, 'codecs') || validCodecs(item.codecs))
        && (!Object.hasOwn(item, 'latency_class') || LATENCY_CLASSES.has(item.latency_class))
        && (!Object.hasOwn(item, 'enabled') || typeof item.enabled === 'boolean');
}
function validCapabilities(data, service) {
    return exact(data, ['service', 'ingest', 'egress'], ['transcode'])
        && data.service === service
        && Array.isArray(data.ingest) && data.ingest.length <= 32 && data.ingest.every(validIngestItem)
        && Array.isArray(data.egress) && data.egress.length <= 32 && data.egress.every(validEgressItem)
        && (!Object.hasOwn(data, 'transcode') || (exact(data.transcode, [], ['allowed', 'targets'])
            && (!Object.hasOwn(data.transcode, 'allowed') || typeof data.transcode.allowed === 'boolean')
            && (!Object.hasOwn(data.transcode, 'targets') || validCodecs(data.transcode.targets))));
}

/** Streaming capabilities discovery (contracts/streaming/capabilities.v1.json) for one streaming service. */
function createStreamingCapabilitiesClient(client) {
    if (!client || typeof client.request !== 'function') throw new TypeError('createStreamingCapabilitiesClient requires an OpenVibe client');
    return Object.freeze({
        /** Read one service's ingest/egress/transcode capabilities; the answer is validated against the contract. */
        async capabilities(service = 'live', { signal } = {}) {
            if (typeof service !== 'string' || !SERVICE_NAME.test(service)) throw new TypeError('streaming capabilities service must match [a-z][a-z0-9-]{1,40}');
            // Anyone may read discovery: never an SDK token, never a configured or context Authorization/Cookie.
            const response = await client.request({
                service, auth: false,
                credentials: 'omit', stripHeaders: ['authorization', 'cookie'], redirect: 'manual',
                path: `/api/v1/streaming/capabilities?service=${encodeURIComponent(service)}`,
                signal,
            });
            const data = readJson(response, 'streaming capabilities');
            if (!validCapabilities(data, service)) invalid(response, 'streaming capabilities');
            return data;
        },
    });
}

module.exports = { createStreamingCapabilitiesClient };
