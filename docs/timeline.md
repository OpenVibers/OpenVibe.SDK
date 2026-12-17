# Media timelines

`client.timeline(stream)` binds one positive OpenVibe.Live stream ID to Media's UTC timeline API. It does not start ingest, enable the rollout, discover a private stream, or give anyone permission to clip. The Media deployment must support these routes; the SDK does not infer support from the SDK version or substitute Live/VOD offsets when Media refuses the request.

```js
const { createClient, newIdempotencyKey } = require('openvibe-sdk');
const sdk = createClient({ tokenProvider: myAuthorizedTokenProvider });
const timeline = sdk.timeline(3222);
const snapshot = await timeline.get({ signal });
```

A snapshot contains a revision, committed live edge, chronological half-open UTC ranges, known gaps and markers. The stream's `started_at` need not be the first retained range; an old edge does not imply a stream is currently live. `timeline.hls({ signal })` fetches the authorized playlist as text and `timeline.thumbnails({ signal })` fetches the authorized WebVTT cues as text. A missing or denied read is not an empty timeline. All reads ask a dynamic provider for `media.timeline.read` at `openvibe.media`; the server still authorizes each operation and each media item.

```js
// Save this key with your intended action before sending; use the same key if its outcome is unknown.
const idempotencyKey = newIdempotencyKey();
const { result } = await timeline.createClip(
    { from: '2026-12-17T09:12:00Z', to: '2026-12-17T09:12:20Z' },
    { idempotencyKey, signal },
);
const current = await timeline.clipStatus(result.clip.id, { signal });
```

The requested timestamps are RFC 3339 UTC with uppercase `Z`, up to three decimal places. `from` is inclusive and `to` exclusive. Media verifies continuity, visibility, clip rights and idempotency. A 202 is acceptance, not proof a clip is ready, public, or even playable; `actual` can be null while processing. The SDK validates the returned status location without following redirects or retrying with a second route. A rejected or cancelled action must not silently generate a new key. Clip creation asks the provider for `media.timeline.clip.create`; it does not request that permission for reads. Never embed a service credential in a browser.

For a passed-in client, `createTimelineClient(sdk, stream)` is exported from `openvibe-sdk/timeline`. Both Node CJS/ESM and the browser client use the same implementation. Fixtures in this repository are wire examples, not evidence of a Media deployment.
