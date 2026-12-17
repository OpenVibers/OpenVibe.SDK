# Media timelines

`client.timeline(objectId)` binds one canonical Media object ID (`med_…`) to Media's timeline API. This can be a recording, upload, clip, or other eligible object. Resolve a legacy Live stream or recording ID through that product's authorized discovery before calling; the SDK never guesses an object or accepts numeric aliases. The Media deployment must support these routes; the SDK does not enable ingest, give anyone permission to clip, or substitute an older endpoint when Media refuses the request.

```js
const { createClient, newIdempotencyKey } = require('openvibe-sdk');
const sdk = createClient({ tokenProvider: myAuthorizedTokenProvider });
const timeline = sdk.timeline('med_01K9WC28KB3AXPVD0C9W3E7Y6F');
const snapshot = await timeline.get({ signal });
```

A snapshot contains a revision, committed live edge, chronological half-open elapsed ranges, gaps and markers. Elapsed coordinates are integer milliseconds. The UTC coordinates are available only when Media has verified a time anchor. A recording's `started_at` need not be the first retained range; an old edge does not imply a stream is currently live.

`timeline.hls({ signal })` returns the authorized playlist text. `timeline.thumbnails({ signal })` fetches `thumbs.vtt`: it returns `{ state: 'ready', text }` or `{ state: 'pending', retryAfter }` for an accepted derivation and does not auto-poll. VTT cues already contain the opaque sprite URLs and their sprite coordinates. Do not construct sprite addresses from storage keys, timestamps, or filenames. A missing or denied read is not an empty timeline. All reads ask a dynamic provider for `media.timeline.read` at `openvibe.media`; the server still authorizes each operation and each media item.

```js
// Save this key with your intended action before sending; use the same key if its outcome is unknown.
const idempotencyKey = newIdempotencyKey();
const { result } = await timeline.createClip(
    { from: '2026-12-17T09:12:00Z', to: '2026-12-17T09:12:20Z' },
    { idempotencyKey, signal },
);
const current = await timeline.clipStatus(result.clip_object_id, { signal });
```

Use either the UTC pair `from/to` (RFC 3339 with uppercase `Z` and up to three decimal places) or the elapsed pair `from_ms/to_ms` (nonnegative integer milliseconds). The first bound is inclusive; the second exclusive. Media verifies continuity, visibility, clip rights and idempotency. A 202 is acceptance, not proof a clip is ready, public, or even playable; `actual` can be null while processing. The SDK validates the status location with the new canonical clip object ID, not the nested legacy numeric ID, without following redirects or trying an alias. A rejected or cancelled action must not silently generate a new key. Clip creation asks the provider for `media.timeline.clip.create`; it does not request that permission for reads. Never embed a service credential in a browser.

For a passed-in client, `createTimelineClient(sdk, objectId)` is exported from `openvibe-sdk/timeline`. Both Node CJS/ESM and the browser client use the same implementation. Fixtures in this repository are wire examples, not evidence of a Media deployment.
