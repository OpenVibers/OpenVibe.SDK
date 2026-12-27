'use strict';

/*
 * Not published. Media main serves no GET /v1/moments/:objectId (Media #727 closed unmerged), so every caller would get
 * Media's catch-all 404. No package.json export, root, browser, ESM or bundle namespace and no client.moments(objectId)
 * reaches this module, and test/moments.test.js fails if one does. Publish it in the change that follows the Media
 * route landing on main, checked against the contract that route actually serves.
 */

const { OpenVibeError } = require('./core/errors');

const READ = 'media.timeline.read';
const MEDIA_ID = /^med_[0-9A-HJKMNP-TV-Z]{26}$/;
const MOMENT_ID = /^hl_[0-9a-f]{20}$/;
const MAX = Number.MAX_SAFE_INTEGER;

const record = (value) => !!value && typeof value === 'object' && !Array.isArray(value);
const isObjectId = (value) => typeof value === 'string' && MEDIA_ID.exec(value)?.[0] === value;
const isOffset = (value) => Number.isSafeInteger(value) && value >= 0 && value <= MAX;

function objectId(value) {
    if (!isObjectId(value)) throw new TypeError('moments requires a canonical Media object ID');
    return value;
}

function bound(name, value, min, max) {
    if (!Number.isSafeInteger(value) || value < min || value > max) {
        throw new TypeError(`${name} must be an integer between ${min} and ${max}`);
    }
    return value;
}

function invalid(response, what) {
    throw new OpenVibeError({
        code: 'sdk.bad_response',
        message: `Media returned an invalid ${what}`,
        status: response && response.status,
        requestId: response && response.requestId,
        traceId: response && response.traceId,
    });
}

function typeOf(response) {
    return String((response.headers && response.headers.get && response.headers.get('content-type')) || '').split(';')[0].trim().toLowerCase();
}

function exact(value, required, optional = []) {
    if (!record(value)) return false;
    const allowed = new Set([...required, ...optional]);
    return required.every((key) => Object.hasOwn(value, key)) && Object.keys(value).every((key) => allowed.has(key));
}

function readTrack(track) {
    return exact(track, ['available'], ['reason'])
        && typeof track.available === 'boolean'
        && (!Object.hasOwn(track, 'reason') || (typeof track.reason === 'string' && track.reason.length >= 1 && track.reason.length <= 64));
}

function readMoment(moment, docObject, fromMs, toMs) {
    return exact(moment, ['id', 'object_id', 'from_ms', 'to_ms', 'score', 'reasons'])
        && typeof moment.id === 'string' && MOMENT_ID.test(moment.id)
        && moment.object_id === docObject
        && isOffset(moment.from_ms) && isOffset(moment.to_ms)
        && moment.from_ms >= fromMs && moment.to_ms <= toMs && moment.to_ms > moment.from_ms
        && Number.isSafeInteger(moment.score) && moment.score >= 0 && moment.score <= 100
        && Array.isArray(moment.reasons) && moment.reasons.length <= 8
        && moment.reasons.every((reason) => typeof reason === 'string' && reason.length >= 1 && reason.length <= 120);
}

function readDocument(response, source) {
    if (response.status !== 200 || typeOf(response) !== 'application/json' || !record(response.data)) invalid(response, 'moments document');
    const doc = response.data;
    if (!exact(doc, ['object_id', 'revision', 'from_ms', 'to_ms', 'bucket_ms', 'window_ms', 'tracks', 'moments'])
        || doc.object_id !== source
        || !isOffset(doc.revision)
        || !isOffset(doc.from_ms) || !isOffset(doc.to_ms) || doc.to_ms <= doc.from_ms
        || !Number.isSafeInteger(doc.bucket_ms) || doc.bucket_ms < 1000
        || !Number.isSafeInteger(doc.window_ms) || doc.window_ms < doc.bucket_ms
        || !exact(doc.tracks, ['speech', 'sound', 'markers'])
        || !readTrack(doc.tracks.speech) || !readTrack(doc.tracks.sound) || !readTrack(doc.tracks.markers)
        || !Array.isArray(doc.moments) || doc.moments.length > 20
        || !doc.moments.every((moment) => readMoment(moment, source, doc.from_ms, doc.to_ms))) {
        invalid(response, 'moments document');
    }
    return doc;
}

/** Automatic highlight moments for one canonical Media object (GET /v1/moments/:objectId; unpublished, see above). */
function createMomentsClient(client, sourceId) {
    if (!client || typeof client.request !== 'function') throw new TypeError('createMomentsClient requires an OpenVibe client');
    const source = objectId(sourceId);
    return Object.freeze({
        objectId: source,
        async get({ limit, windowMs, minScore, fromMs, toMs, signal } = {}) {
            const query = {};
            if (limit !== undefined) query.limit = bound('limit', limit, 1, 20);
            if (windowMs !== undefined) query.window_ms = bound('windowMs', windowMs, 5000, 300000);
            if (minScore !== undefined) query.min_score = bound('minScore', minScore, 0, 100);
            if (fromMs !== undefined) query.from = bound('fromMs', fromMs, 0, MAX);
            if (toMs !== undefined) query.to = bound('toMs', toMs, 0, MAX);
            if (query.from !== undefined && query.to !== undefined && query.to <= query.from) {
                throw new TypeError('toMs must be greater than fromMs');
            }
            const response = await client.request({
                service: 'media', audience: 'openvibe.media', scope: READ, redirect: 'manual',
                path: `/v1/moments/${source}`, query, signal,
            });
            return readDocument(response, source);
        },
    });
}

module.exports = { createMomentsClient };
