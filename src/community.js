'use strict';
/**
 * openvibe-sdk/community: OpenVibe.Community pastes (/api/pastes). Browser-safe.
 *
 * Browsers call as the signed-in person (Network ov_token cookie with credentials: 'include', or
 * a Bearer user JWT) or anonymously. First-party services call with a Network service token
 * (audience openvibe.community, community.paste.create / .write / .moderate) and say who they
 * act for:
 *   actingSubject: 'usr_…' | 'gst_…'   -> X-OV-Subject (without it a write is anonymous)
 *   origin: 'ai'                       -> X-OV-Origin: ai (AI output; never attributed to a person,
 *                                         so no subject is sent with it)
 *   sourceRef: { service, type, id }   -> X-OV-Source-Ref (EntityRef, e.g. the stream it came from)
 *   staff: true                        -> X-OV-Staff: 1 (the acting person is staff; needs .moderate)
 * Community ignores X-OV-* headers from browsers.
 *
 * The Feed and status posts are here too: feed() reads GET /api/v1/feed (one stream from Pulse across every
 * OpenVibe site) and posts.create() posts text with up to four pictures. Shared typed comment threads are exposed
 * as comments.*, including the owner-service attachment upload for Community paste comments.
 */
const { isOpenVibeError } = require('./core/errors');
const { isActingSubjectId } = require('./core/ids');
const { paginate, offsetPager } = require('./core/paginate');

const enc = encodeURIComponent;

// An address a service forwards for the person it calls for (forwardedFor): IPv4 or IPv6 characters only, so a header
// can never carry anything else.
const FORWARDED_RE = /^[0-9A-Fa-f:.]{2,45}$/;

function actingHeaders({ actingSubject, origin, sourceRef, staff, forwardedFor } = {}) {
    const h = {};
    if (origin !== undefined && origin !== null) {
        if (origin !== 'ai' && origin !== 'user') throw new TypeError('origin must be "ai" or "user"');
        h['X-OV-Origin'] = origin;
    }
    if (actingSubject && origin !== 'ai') {
        if (!isActingSubjectId(actingSubject)) throw new TypeError('actingSubject must be a usr_… or gst_… subject id');
        h['X-OV-Subject'] = actingSubject;
    }
    if (sourceRef) h['X-OV-Source-Ref'] = typeof sourceRef === 'string' ? sourceRef : JSON.stringify(sourceRef);
    if (staff) h['X-OV-Staff'] = '1';
    // 0.209.0 (12-12): a service calling for a visitor forwards their address, so Community's per-address limits count
    // people and not the service (Live's comments client did this by hand; moving the sites' comment clients onto the
    // SDK, plan 10r b, needs it here).
    if (forwardedFor) {
        const ip = String(forwardedFor).trim();
        if (!FORWARDED_RE.test(ip)) throw new TypeError('forwardedFor must be an IP address');
        h['X-Forwarded-For'] = ip;
    }
    return h;
}

function createCommunityClient(client, defaults = {}) {
    const { baseUrl } = defaults;
    const pick = (o) => ({ actingSubject: o.actingSubject, origin: o.origin, sourceRef: o.sourceRef, staff: o.staff, forwardedFor: o.forwardedFor });
    const base = pick(defaults);

    function call(opts, perCall = {}) {
        const acting = { ...base };
        for (const [k, v] of Object.entries(pick(perCall))) if (v !== undefined) acting[k] = v;
        return client.json({
            service: 'community', baseUrl, audience: 'openvibe.community', ...opts,
            headers: { ...actingHeaders(acting), ...opts.headers }, signal: perCall.signal,
        });
    }
    const orNull = (p) => p.catch((err) => { if (isOpenVibeError(err) && err.status === 404) return null; throw err; });
    const once = { idempotencyKey: false };     // Community does not dedupe these writes: never repeat them

    const pastes = {
        /** { pastes, total, limit, offset } — query: limit, offset, type, search, sort, origin, username */
        list: (query = {}, o = {}) => call({ path: '/api/pastes', query }, o),
        iterate(query = {}, o = {}) {
            const limit = query.limit || 50;
            return paginate(offsetPager(async (offset) => {
                const page = await pastes.list({ ...query, limit, offset }, o);
                return { items: page.pastes || [], total: page.total };
            }, { limit }), { cursor: query.offset || 0 });
        },
        /** { paste, liked } or null. noView: true does not count a view. */
        get: (slug, { noView, ...o } = {}) => orNull(call({ path: `/api/pastes/${enc(slug)}`, query: { no_view: noView ? '1' : undefined } }, o)),
        /**
         * Text paste: { title?, content, language?, visibility?, burn_after_read?, is_nsfw?, … }.
         * Screenshot paste: { screenshot: Blob|File|Buffer, filename?, title?, visibility? } (multipart).
         * -> { id, slug, url, … }
         */
        create(input = {}, o = {}) {
            if (input.screenshot != null) {
                const { screenshot, filename, contentType, ...fields } = input;
                const form = new FormData();
                for (const [k, v] of Object.entries(fields)) if (v !== undefined && v !== null) form.append(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
                const blob = typeof Blob !== 'undefined' && screenshot instanceof Blob ? screenshot : new Blob([screenshot], { type: contentType || 'image/png' });
                form.append('screenshot', blob, filename || (screenshot && screenshot.name) || 'screenshot.png');
                return call({ method: 'POST', path: '/api/pastes', form, ...once }, o);
            }
            return call({ method: 'POST', path: '/api/pastes', json: input, ...once }, o);
        },
        /** { paste } — owner or staff. */
        update: (slug, patch, o = {}) => call({ method: 'PUT', path: `/api/pastes/${enc(slug)}`, json: patch }, o),
        delete: (slug, o = {}) => call({ method: 'DELETE', path: `/api/pastes/${enc(slug)}` }, o),
        /** A copy of a text paste owned by the caller -> { id, slug, url, … } */
        fork: (slug, o = {}) => call({ method: 'POST', path: `/api/pastes/${enc(slug)}/fork`, json: {}, ...once }, o),
        /** Toggles the caller's like -> { liked, likes }. */
        like: (slug, o = {}) => call({ method: 'POST', path: `/api/pastes/${enc(slug)}/like`, ...once }, o),
        /** Counts a copy -> { copies }. */
        copy: (slug, o = {}) => call({ method: 'POST', path: `/api/pastes/${enc(slug)}/copy`, ...once }, o),
        versions: (slug, o = {}) => call({ path: `/api/pastes/${enc(slug)}/versions` }, o),
        byUser: (username, query = {}, o = {}) => call({ path: `/api/pastes/by-user/${enc(username)}`, query }, o),
        config: (o = {}) => call({ path: '/api/pastes/config' }, o),
        comments: {
            /** { comments, total } */
            list: (slug, query = {}, o = {}) => call({ path: `/api/pastes/${enc(slug)}/comments`, query }, o),
            /** { content, parent_id? } -> { comment } */
            create: (slug, input, o = {}) => call({ method: 'POST', path: `/api/pastes/${enc(slug)}/comments`, json: input, ...once }, o),
            delete: (slug, commentId, o = {}) => call({ method: 'DELETE', path: `/api/pastes/${enc(slug)}/comments/${enc(commentId)}` }, o),
        },
    };

    /**
     * One page of public activity. Keep the same filters when passing next_cursor back as cursor;
     * a filtered page may be empty with a non-null cursor. kind=live means currently on air,
     * kind=stream means a past broadcast; live_now carries the current status on either kind.
     */
    const feed = (query = {}, o = {}) => call({
        path: '/api/v1/feed',
        query: { kind: query.kind, site: query.site, q: query.q, cursor: query.cursor, limit: query.limit,
            following: query.following === true || query.following === 1 ? '1' : undefined },
    }, o);
    // Named form used by new integrations; the callable form remains for existing SDK consumers.
    feed.list = feed;
    const posts = {
        /**
         * A status post in the Feed at once: { text, pictures?: [{ media_id, alt }] } (at most four, alt required,
         * each media_id a Media object the person owns). -> { id, post_id, text, url, pictures, created_at }
         */
        create: (input = {}, o = {}) => call({ method: 'POST', path: '/api/v1/posts', json: input, ...once }, o),
    };

    const comments = {
        /** Resolve an EntityRef to its shared thread (created by the first write). */
        resolve: (ref, o = {}) => call({ method: 'POST', path: '/api/v1/comments/threads/resolve', json: { ref }, ...once }, o),
        /** Read a page; sort is old|new, or parent pages replies after the first page. */
        get: (id, query = {}, o = {}) => call({ path: `/api/v1/comments/threads/${enc(id)}`, query }, o),
        /** Upload bytes to the service that owns a Community paste, before passing the returned ref to create(). */
        upload: (ref, file, o = {}) => {
            const form = new FormData();
            form.set('ref', JSON.stringify(ref));
            const blob = file instanceof Blob ? file : new Blob([file], { type: o.mediaType || 'application/octet-stream' });
            form.set('file', blob, o.filename || file.name || 'file');
            return call({ method: 'POST', path: '/api/v1/comments/attachments', body: form, ...once }, o);
        },
        /** Add a comment or reply; replies to replies are filed under their first comment. */
        create: (id, input, o = {}) => call({ method: 'POST', path: `/api/v1/comments/threads/${enc(id)}/comments`, json: input, ...once }, o),
        /** One comment with its thread (and the thread's ref), or null when there is no such visible comment. */
        one: (commentId, o = {}) => orNull(call({ path: `/api/v1/comments/${enc(commentId)}` }, o)),
        edit: (commentId, input, o = {}) => call({ method: 'PATCH', path: `/api/v1/comments/${enc(commentId)}`, json: input }, o),
        delete: (commentId, o = {}) => call({ method: 'DELETE', path: `/api/v1/comments/${enc(commentId)}` }, o),
        /** A thread's reactions per section: { sections: { <section_id>: { up, down } } }. */
        sections: (id, o = {}) => call({ path: `/api/v1/comments/threads/${enc(id)}/section-reactions` }, o),
        /** The acting person's reaction to one section ({ section_id, value }: 1, -1 or 0 to take it back); never repeated. */
        reactToSection: (id, input, o = {}) => call({ method: 'POST', path: `/api/v1/comments/threads/${enc(id)}/section-reactions`, json: input, ...once }, o),
        /** Undo the acting person's own delete, inside Community's two minutes. */
        restore: (commentId, o = {}) => call({ method: 'POST', path: `/api/v1/comments/${enc(commentId)}/restore`, ...once }, o),
        visibility: (id, visibility, o = {}) => call({ method: 'PUT', path: `/api/v1/comments/threads/${enc(id)}/visibility`, json: { visibility } }, o),
    };

    return {
        pastes,
        comments,
        feed,
        posts,
        /** The same client acting for someone else: as('usr_…') or as({ actingSubject, origin, sourceRef, staff }). */
        as(who) {
            const next = typeof who === 'string' ? { actingSubject: who } : { ...who };
            return createCommunityClient(client, { ...defaults, ...next });
        },
        headers: () => actingHeaders(base),
    };
}

module.exports = { createCommunityClient, actingHeaders };
