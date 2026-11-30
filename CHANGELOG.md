# Changelog

All notable changes to this project are documented in this file. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project follows
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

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

[0.4.0]: https://github.com/ningh123/pi-token-rate/compare/v0.3.2...v0.4.0
[0.3.2]: https://github.com/ningh123/pi-token-rate/compare/v0.3.1...v0.3.2
[0.3.1]: https://github.com/ningh123/pi-token-rate/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/ningh123/pi-token-rate/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/ningh123/pi-token-rate/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/ningh123/pi-token-rate/releases/tag/v0.1.0
