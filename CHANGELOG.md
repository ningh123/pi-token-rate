# Changelog

All notable changes to this project are documented in this file. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project follows
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.4.1] - 2026-12-02

### Changed

- The headline rate now covers the whole session. The growth of what a running
  subagent child reports is fed into the same live series as the session's own
  streamed deltas, so a pi-subflow workflow or a pi-subagents run makes the
  `tok/s` number and the trace move instead of only the `sub` segment. Only the
  live views feed it — never the settled `cost` report, whose totals may
  predate this instance and would replay as a burst — and a child's first
  reported total is taken as a baseline, so a meter that loads mid-run does not
  claim work it never watched. A first notice may already carry a total — an ask
  first sighted mid-run, or one of a resumed run — and whatever it carries is
  that baseline, never throughput. Child output arrives at each
  turn rather than per delta, so a rate that still holds some is shown with
  `~`; so is one held while a running child has gone quiet — the line advances
  its own clock then, so the number sinks instead of hanging on a reading that
  has gone stale. `avg`, `peak`, `spread`, the session total, and the message in
  flight keep describing the session's own replies, and a child bar can never
  become a message's recorded peak. The `children` row of `/token-rate stats`
  now says which of those figures hold its tokens.

### Fixed

- A child's turn is measured over the interval between that ask's own two
  reports instead of over the meter's clock, so a bar fed by a child is the rate
  its turn ran at: a 55-second turn of 2000 tokens read as thousands of tokens a
  second, and now reads as the ~37 it produced.
- A tick of the child clock no longer discards the open trace bucket. The tick
  ran through the path that drops a bucket to hold the trace still while a tool
  runs, so every tick that crossed a bucket boundary threw away whatever the
  session had streamed into it — about half the bars of a long reply.
- An ask that settles leaves the live children at once, once its final total has
  been fed. pi-subflow counts a billed ask that reported nothing in
  `unresolvedAsyncChildren` instead of listing it in `children`, so the cost
  report could never retire it: from the first cancelled ask on, the count never
  returned to zero and the line kept sinking with `~` after the last child had
  ended.
- A child that is running before its first report — queued behind the
  concurrency limit, or on a first turn that has not ended — now holds the
  clock, so the rate ages and carries `~` instead of freezing on its last
  reading. A meter that loads mid-run and takes the first total as a baseline
  no longer freezes either.
- An ask that a stop cancelled and a resume ran again now starts a new baseline
  instead of being held at the previous total, and the report that counted the
  previous attempt no longer keeps the new attempt's output out of the series.
- A `cost` report that names another session is ignored: two runtimes of one
  engine can listen on the same request channel while a session is replaced, and
  each answers with its own session's account.
- A `pi-subflow:usage` event that carries no usage block is read as no news
  rather than as a total of zero, so the next real total is not replayed from it.
- The `~` marker now follows the average it describes instead of a clock beside
  it: a rate that still held about a third of a child's output was shown as
  exact one smoothing constant after the report, and the same marker no longer
  appears on a session average the headline falls back to.
- A child bar no longer keeps the next bar, which is the session's own, out of
  the recorded message peak.
- Learning a new calibration no longer rescales a child's reported usage, which
  credited that output again as a burst at a rate nobody produced.
- A child's output reaching the live series in the same instant as another
  observation no longer flips the marker without moving the number.
- The test fixtures now mirror what pi-subflow sends: `childTotal` and `total`
  are derived from the children as the server derives them, an unbilled row
  carries the zeroed usage it is reported with, and a success reply is the
  envelope the server emits. The suite covers the settle of an ask that reported
  nothing, a restarted ask's smaller total, a child that has not reported yet,
  another session's report, a turn measured over its own interval, and a tick
  that must not empty the trace.

## [0.4.0] - 2026-11-30

### Added

- pi-subflow children are counted beside pi-subagents'. A pi-subflow ask is its
  own pi session too, so its output never streams here: the meter now reads the
  engine's `cost` accounting on `pi-subflow:rpc:v1:request` and its live usage
  on `pi-subflow:usage`, replaces each ask's cumulative total under a key of
  its run and its ask (one run settles many asks), and sums both engines into
  the one `sub 92k tok` segment and the one `children` row. The report's
  `parent` total is ignored, because this session already measures its own
  turns, and an event from another session is ignored as well. Readiness and
  the settled-ask and job-view notices drive the settled reads; live usage is
  pushed after every child turn, so nothing is polled. A replayed or cached
  ask is never counted, live or from the report, and a report that already
  counts an ask keeps a later usage event from adding it again.

## [0.3.2] - 2026-10-29

### Changed

- Live subagent reads are driven by notices instead of a cadence. While
  children ran, the live view was read every two seconds whether anything had
  changed or not. pi-subagents now announces every change to its background
  job view (`subagent:jobs-changed`, 0.83.0+), and a foreground child reports
  progress through the `subagent` tool call hosting it, so a read happens when
  something actually changed: notices are coalesced to at most one read per
  second, a notice that arrives while a read is in flight queues one trailing
  read, and launch and completion notices still read at once. A quiet-period
  watcher keeps the old two-second cadence while children run — or a
  `subagent` call hosting one is still open, ahead of the fleet listing it —
  and no notice arrives, so a pi-subagents older than the notices, and any
  session it never sends them in, falls back to exactly the polling this
  replaces. The `cost` accounting is untouched: still read at turn boundaries
  only, exactly as its contract asks.

### Fixed

- Live reads survive a `/reload` that leaves runs behind: any notice now
  opens a read — including the job-view changes a reloaded pi-subagents emits
  for runs that survived the reload — and a read that reports any child
  active sustains the fallback cadence on its own. Before, async runs left
  behind by a reload were read only at their completion notice, and a
  foreground child whose call opened before the reload kept a stale total
  until its call ended.

## [0.3.1] - 2026-10-22

### Added

- Subagent output is now visible while children run. The `cost` accounting is
  reconciled at turn boundaries and counts a child only once its final metadata
  is written, so a running child contributed nothing to the segment: a family
  of children could produce tokens at full speed while the meter showed none
  of it. While children run, their per-child totals are now read live from the
  fleet view of pi-subagents' in-process `status` RPC — the same active-children
  projection its own widgets draw, refreshed as each child turn ends — merged
  as a disjoint union with the finalized accounting: finished children from
  `cost`, running children from the fleet view, workflow steps asked for
  per run so an aggregate row can never double count the children a report
  already holds. The reads are triggered by async-launch and completion
  notices and by the `subagent` tool calls that host foreground children, they
  last exactly as long as something is running, and they never touch the
  session-walking `cost` report, whose contract stays at turn boundaries.

### Fixed

- A cost report that counts no children at all now clears the segment instead
  of leaving the previous branch's numbers on the line after a branch switch:
  an empty account is a valid report, not an unreadable one.

### Notes

- Child output never enters the average, the peak, the spread or the trace: a
  total that cannot be timed is accounting, not a rate — the same rule a
  summarization call follows. Without pi-subagents the segment and the row
  never appear; an unanswered request costs one timer and is asked again at the
  next boundary.

## [0.3.0] - 2026-10-11

### Added

- Subagent children are accounted. A child run by pi-subagents is its own pi
  session, so its output never streams to this session's events — the meter was
  blind to a family of children producing tokens at full speed while the parent
  idled. The line now carries what pi-subagents' in-process `cost` RPC reports:
  a `sub 92k tok` segment with the cumulative child output, read at session
  start, on the readiness notice, and at every settled turn, exactly the turn
  boundaries its contract asks for. The report gains a `children` row with the
  subagent count.
- A `+` after the child output — `sub 92k+ tok` — marks a lower bound, shown
  when pi-subagents could not read some async child's usage, with the caveat on
  the report.

### Fixed

- A readiness notice from pi-subagents now supersedes an unanswered request
  instead of being suppressed by it: the startup request is sent before the
  bridge can answer, and the guard that prevents stacked requests would have
  kept the first report from ever arriving until the next turn boundary.

### Notes

- Child output never enters the average, the peak, the spread or the trace: a
  total that cannot be timed is accounting, not a rate — the same rule a
  summarization call follows. Without pi-subagents the segment and the row
  never appear; an unanswered request costs one timer and is asked again at the
  next boundary.

## [0.2.0] - 2026-10-11

### Added

- Branch summaries are measured. `/tree` summarization is a model call in the
  same shape as compaction — outside the agent loop, so nothing streams — and it
  is now timed, counted and stored in the session. The statistics cover a branch
  switch, which the README claimed and the extension did not do.
- `/token-rate stats` gained a `summaries` row: the number of summarization
  calls, their output tokens and their total end-to-end time, so the difference
  between the session output and the measured replies is on the report instead
  of only in a footnote.
- The line reads `⚡ ░ summarizing <wait>` while either kind of call runs. The
  label was `compacting`, which is wrong for a branch summary.

### Fixed

- **Summarization no longer contaminates the rates.** A compaction was admitted
  as an ordinary message, so its end-to-end window could drag the session
  average down — a 3k-token summary over 40s took `avg` from 204 to 92 tok/s —
  or hold the session peak for the rest of the session, where 3k over 9s made
  `peak` 333 tok/s. Those windows are prefill, queueing and retries rather than
  tokens arriving, which is exactly what the average and the peak exclude
  elsewhere. Summaries are now counted apart: their tokens towards the output,
  nothing towards `avg`, `peak`, `spread`, `generated` or the message count.
- **An aborted branch summary no longer leaves the line waiting forever.** pi
  emits no terminal event for it — `navigateTree` returns without `session_tree`
  — so the line now reconciles the claim against `ctx.isIdle()` on every frame.
  The claim and the measurement are separate: a frame that ends the claim early
  costs a line, never a record.
- **A buffered response stays buffered across `/reload` and `/resume`.** The flag
  that holds a front-loaded window out of the peak and the average was measured
  but never written to the session, so after a reload the record came back as an
  ordinary one: the caveat disappeared and the peak it had been withheld from
  came back with it.
- `kind` is validated when session entries are read, so an unknown value in a
  hand-edited session file is not mistaken for a known one.

### Changed

- Sessions written by 0.1.0 that contain compaction records are read with those
  records excluded from the rates, so a resumed session's `avg` and `peak` can
  rise where a summary had been pulling them down. The new `summaries` row
  accounts for the difference.

## [0.1.0] - 2026-09-30

### Added

- The first release: session-wide output-token throughput on one adaptive line
  above or below the editor, with a live smoothed rate, a time-based trace, the
  progress of the message in flight, the mean time to first token, the session
  average, the session peak and the session output, plus `/token-rate stats`,
  `/token-rate reset` and configurable position, detail, tick and window.

[0.4.1]: https://github.com/ningh123/pi-token-rate/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/ningh123/pi-token-rate/compare/v0.3.2...v0.4.0
[0.3.2]: https://github.com/ningh123/pi-token-rate/compare/v0.3.1...v0.3.2
[0.3.1]: https://github.com/ningh123/pi-token-rate/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/ningh123/pi-token-rate/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/ningh123/pi-token-rate/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/ningh123/pi-token-rate/releases/tag/v0.1.0
