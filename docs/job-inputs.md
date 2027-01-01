# Job inputs and timed pieces

Two server modules for any job that carries sound or another big input: Live captions first, then recordings, clips
and audio quotes (plan-captions-1223, steps 1 to 4). Both are off until a service calls them; nothing changes for a
service that does not.

## `openvibe-sdk/job-inputs`: big inputs outside the job row

Until now a caption job carried its 10 s of sound (about 426 KB as base64) inside the job, and Run and Bot each kept
the row, so the sound sat twice in PostgreSQL. With this module the job carries a descriptor of about 150 bytes and the
bytes sit in Valkey for a short time.

```js
const { createJobInputs } = require('openvibe-sdk/job-inputs');
const inputs = createJobInputs({ valkey });          // without Valkey: this process only (tests, one-process tools)

const audio = await inputs.put(wav, { scope: 'svc:live', type: 'audio/wav' });
// → { ref: 'ji_…', sha256, bytes, type, expires_at }: the job carries this

const wav = await inputs.open(job.args.audio, { scope: job.caller });
await inputs.remove(job.args.audio, { scope: job.caller });   // when the job ends
```

| Rule | What happens |
| --- | --- |
| Lifetime | `ttlSec`, 2 h by default; `put` may ask for less, never more. A `ttlSec` configured above 2 h is cut to 2 h. |
| Scope | The bytes are kept under their caller's scope (hashed in the key name). Opening with another scope finds nothing. |
| Gone | Expired, removed or another caller's: `job_input.gone` (410), the same answer for all three so a ref cannot be probed. Send the job again with fresh bytes; never run it on nothing. |
| Hash | `open` hashes what it read; a different SHA-256 or size is `job_input.mismatch` (409). |
| Limits | One input at most `maxBytes` (8 MB, `job_input.too_large`, 413); one scope at most `scopeBytes` of live inputs (256 MB, `job_input.limit`, 429, retryable). The check and the write are one Valkey script, so two puts at once cannot both pass. Removed and expired inputs stop counting. |
| Store down | The store's own error is thrown, never `job_input.gone`. |

`identity(args, ended)` is the request identity Run and Bot compare a repeated job on (from their
`server/jobs/args-end.js`): a long text by its SHA-256 and size, whether the row still holds it or only `args_ended`
does; an input descriptor by its SHA-256, size and type, never its ref, so a retry that put the same sound again under
a new ref is the same request. Each value is typed, so an argument shaped like a digest is never taken for the text.
An argument named `__proto__` (JSON keeps it as a plain key) is compared like any other, in the row and in `args_ended`.
The ended-arguments sweep stays in each service: it is SQL over that service's own table.

## `openvibe-sdk/timed-pieces`: cut on silence, join once, never the same sound twice

Times are milliseconds on the source's clock, so words line up with the picture and the chat.

```js
const { levels, createCutter, joinWords, createPieceWords } = require('openvibe-sdk/timed-pieces');

const cutter = createCutter({ t0: streamStartMs });          // 20 ms frames by default
for (const level of levels(pcm16)) {
    const piece = cutter.push(level);                        // { t0, t1, silent } or null
    if (piece) queue(piece);
}

const words = createPieceWords({ valkey, run: (piece, { model, language }) => transcribe(piece) });
const timed = await words.of({ ...piece, bytes }, { model: 'whisper-small', language: 'en' });
const transcript = joinWords(pieces.map((p, i) => ({ ...p, words: wordsOf[i] })));
```

- **Cut.** A piece is 6 to 14 s and ends inside a pause (`pauseMs`, 300 ms of frames under `quiet`). A pause before
  6 s is no cut. With no pause by 14 s the piece ends there and the next starts 0.5 s earlier. A long silence becomes
  silent pieces of 6 s or more. `flush()` closes the last piece, which may be shorter.
- **Segment clocks.** Before each segment's levels, call `cutter.segment({ index, t0, wallT0, pendingMs })`.
  Process its return value just like a piece from `push`: a missing index or a source jump over one second closes
  the previous piece without carrying overlap. Times are milliseconds; `wallT0` is optional. Keep a partial frame
  across adjacent segments: `pendingMs` is the duration carried from the last one (default 0, less than a frame).
  On a gap that tail belongs to the piece returned. At the end use `flush(pendingMs)`. A segment piece has
  `durationMs` of audio, `overlapMs` at its start and `atPause` (false on a hard cut). Its `at(ms)` maps a relative
  time to the source and `wallAt(ms)` to wall time, or null when that segment has no wall clock.
- **Join.** In each overlap the same word heard by both pieces is matched by its text and time (nearest first, within
  `toleranceMs`), so "no no" stays two words and each is kept once. Of the possible matchings, the one with the most pairs and then the
  smallest total distance wins, so an earlier word never takes the match a later word is closer to. Each text is matched on its own,
  so two words the pieces heard in a different order ("yes no" and "no yes") both pair and both are kept. A word only one piece heard is kept by the piece
  it sits in the middle of, so a word cut at a piece's edge is dropped there and kept from the other.
- **Cache.** `run` answers words relative to the piece's start: `[{ t0, t1, text, p }]`. They are kept 7 days under
  SHA-256 + model + language + options (key order does not matter) and moved to each piece's own `t0` when answered,
  so the same sound sent again after a retry or a restart is not worked out again. Two equal pieces at once make one
  run, in one process and across workers on the same Valkey, however long it takes: the worker running it renews its lock
  (`lockMs`, 2 min) and the others wait for its answer while the lock is held. A waiter takes over at once if that run
  fails, and after `lockMs` if the worker stops renewing (it died or hangs). A run has `runMs` (10 min) to answer: past
  it, the `signal` `run` was given is aborted, `of()` throws `timed_words.timeout` and a waiter takes over, so a
  transcription that never settles does not hold every retry. That deadline holds with a `cache` you pass in too. A
  waiter follows each worker that takes the lock for at most `runMs + waitMs` from when it took it, so when a stalled
  run is cut off and another worker takes over, the rest wait for that worker's answer instead of running their own. Each lock carries its own token, so a worker that
  paused past `lockMs` never renews or deletes the lock its successor took. `waitMs` (2 min) bounds the wait only while
  Valkey cannot be asked. The bytes are copied when `of()` is called; that copy is
  what is hashed and what `run` gets, so a caller may reuse its buffer straight away. A silent piece is answered `[]` with no run.
- **Failures.** A run that throws, or answers anything but a list of valid words (`timed_words.invalid`), is thrown
  and never cached, so a failure is never kept as "no words".
- **Counts.** `words.stats()` → `{ pieces, ran, cached, silent, failed }` for each stream's numbers.
