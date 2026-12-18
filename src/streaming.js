'use strict';

/**
 * openvibe-sdk/streaming — one registry of a streaming server's adapters (plan-streaming-core-1218 step 4; the owner,
 * 12-18: streaming "highly modular and agnostic of codec or system … reusable shared in a universal way throughout all
 * websites like live, openre.stream, chat").
 *
 * A server (Live, OpenRestream, Chat's calls) registers what it runs instead of hard-coding it in routes:
 *
 *   const streaming = createStreamingRegistry({ service: 'live' });
 *   streaming.ingest({ kind: 'rtmp', codecs: ['h264', 'aac'], url: () => 'rtmp://ingest.openvibe.live/live' });
 *   streaming.ingest({ kind: 'whip', codecs: () => routerCodecs(), enabled: () => config.whip.enabled, url: … });
 *   streaming.egress({ tech: 'mse', codecs: ['h264', 'aac'], latencyClass: 'low',
 *       offer: (stream, ctx) => stream.protocol === 'rtmp' ? { url: …, path: 'remux', container: 'flv', mime: … } : null });
 *
 *   streaming.capabilities()          → streaming.capabilities@1   (GET /api/v1/streaming/capabilities)
 *   streaming.offers(stream, ctx)     → streaming.offer@1          (a live stream's playback, best first)
 *
 * Adding a way in (SRT, RTSP, a pulled HLS) or a way out (WHEP, LL-HLS) is one registration; the capabilities answer
 * and every stream's offers follow. Contract rules the registry keeps (openvibe-contracts 0.475.0):
 * - kind and tech names: a lower-case letter, then letters, digits or dashes, 2 to 24 long;
 * - an ingest URL is listed only where the contract can describe it (https, wss, rtmp(s), srt, rtsp(s));
 * - an offer URL is https or wss with no query, fragment or user info (a credential has nowhere to go), or it is
 *   dropped; an adapter that throws is skipped, never the whole answer;
 * - audience and authorization come from the call (ctx), never from an adapter: a public stream's offers are public
 *   and anonymous, and no adapter can widen that.
 * Browser-safe: no Node modules.
 */

const NAME = /^[a-z][a-z0-9-]{1,23}$/;
const INGEST_URL = /^(?:https|wss|rtmp|rtmps|srt|rtsp|rtsps):\/\//;
const LATENCY = ['realtime', 'low', 'standard'];
const PATHS = ['passthrough', 'remux', 'transcode'];
const AUDIENCE_AUTH = { public: ['anonymous'], unlisted: ['exact_link', 'session', 'service_grant'], private: ['session', 'service_grant'] };

const value = (v, ...a) => (typeof v === 'function' ? v(...a) : v);
const codecList = (v) => [...new Set((value(v) || []).map((c) => String(c).toLowerCase()).filter((c) => /^[a-z0-9][a-z0-9.+-]{0,31}$/.test(c)))].slice(0, 16);

function cleanOfferUrl(u) {
    if (typeof u !== 'string') return null;
    let url;
    try { url = new URL(u); } catch { return null; }
    if (url.protocol !== 'https:' && url.protocol !== 'wss:') return null;
    if (url.search || url.hash || url.username || url.password) return null;
    return u;
}

function createStreamingRegistry({ service } = {}) {
    if (!/^[a-z][a-z0-9-]{1,40}$/.test(String(service || ''))) throw new TypeError('createStreamingRegistry: service must be a lower-case name');
    const ingests = new Map();
    const egresses = new Map();

    function ingest(adapter) {
        const a = adapter || {};
        if (!NAME.test(String(a.kind || ''))) throw new TypeError(`streaming.ingest: bad kind ${a.kind}`);
        if (ingests.has(a.kind)) throw new Error(`streaming.ingest: ${a.kind} is already registered`);
        ingests.set(a.kind, a);
        return api;
    }

    function egress(adapter) {
        const a = adapter || {};
        if (!NAME.test(String(a.tech || ''))) throw new TypeError(`streaming.egress: bad tech ${a.tech}`);
        if (!LATENCY.includes(a.latencyClass)) throw new TypeError(`streaming.egress: ${a.tech} needs latencyClass realtime, low or standard`);
        if (typeof a.offer !== 'function') throw new TypeError(`streaming.egress: ${a.tech} needs offer(stream, ctx)`);
        if (egresses.has(a.tech)) throw new Error(`streaming.egress: ${a.tech} is already registered`);
        egresses.set(a.tech, a);
        return api;
    }

    /** streaming.capabilities@1: what this server accepts and serves, from the registrations as they are now. */
    function capabilities({ transcode = { allowed: false, targets: [] } } = {}) {
        const ing = [...ingests.values()].slice(0, 32).map((a) => {
            const url = value(a.url);
            const out = { kind: a.kind, codecs: codecList(a.codecs) };
            if (typeof url === 'string' && INGEST_URL.test(url)) out.url = url;
            out.enabled = a.enabled === undefined ? true : !!value(a.enabled);
            return out;
        });
        const eg = [...egresses.values()].slice(0, 32).map((a) => ({
            tech: a.tech, codecs: codecList(a.codecs), latency_class: a.latencyClass,
            enabled: a.enabled === undefined ? true : !!value(a.enabled),
        }));
        const t = { allowed: !!(transcode && transcode.allowed), targets: codecList(transcode && transcode.targets) };
        return { service, ingest: ing, egress: eg, transcode: t };
    }

    /**
     * streaming.offer@1 for one stream: each enabled egress adapter in registration order may return one offer (or
     * null). ctx: { audience = 'public', authorization = 'anonymous', live = true, ...anything the adapters read }.
     */
    function offers(stream, ctx = {}) {
        const audience = ctx.audience || 'public';
        const authorization = ctx.authorization || AUDIENCE_AUTH[audience]?.[0];
        if (!AUDIENCE_AUTH[audience] || !AUDIENCE_AUTH[audience].includes(authorization)) throw new TypeError(`streaming.offers: ${authorization} does not fit a ${audience} stream`);
        const list = [];
        for (const a of egresses.values()) {
            if (a.enabled !== undefined && !value(a.enabled)) continue;
            let o;
            try { o = a.offer(stream, ctx); } catch { o = null; }
            if (!o || typeof o !== 'object') continue;
            const url = cleanOfferUrl(o.url);
            if (!url) continue;
            const path = PATHS.includes(o.path) ? o.path : 'passthrough';
            const offer = { tech: a.tech, url, latency_class: LATENCY.includes(o.latency_class) ? o.latency_class : a.latencyClass, path };
            for (const k of ['container', 'mime']) if (typeof o[k] === 'string') offer[k] = o[k];
            const codecs = codecList(o.codecs);
            if (codecs.length) offer.codecs = codecs.slice(0, 8);
            if (typeof o.dvr === 'boolean') offer.dvr = o.dvr;
            if (Array.isArray(o.seek_ranges)) offer.seek_ranges = o.seek_ranges;
            offer.audience = audience;
            offer.authorization = authorization;
            offer.delivery = 'direct';
            list.push(offer);
        }
        return { stream_id: String(stream && stream.id), live: ctx.live !== false, audience, offers: list };
    }

    const api = {
        ingest, egress, capabilities, offers,
        kinds: () => [...ingests.keys()],
        techs: () => [...egresses.keys()],
    };
    return api;
}

module.exports = { createStreamingRegistry };
