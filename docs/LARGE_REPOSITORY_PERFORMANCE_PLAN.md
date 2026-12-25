# Lucid Git performance plan for large Unreal operations

**Status** — Proposed implementation and test protocol for the Windows Electron app. The targets below are starting budgets. The full stress matrix has not been run.

**Goal** — During Fix Up Redirectors, a developer can browse Changes, inspect locks, request Fetch and see what is running. When Unreal finishes, the app shows the exact Git and LFS state, including edits made during a scan.

## Evidence and baseline

The December 25, 2026 Lucid Git 1.5.5 log for INFERIUS recorded 8,948 status entries, a burst of 32,283 watcher events and consecutive status scans of 11.9, 21.1 and 22.1 seconds. A separate 51.8-second main-process stall showed synchronous file reads, renames and flushes. Fetch completed in 0.8 and 1.4 seconds around that stall. A later fetch took 24.2 seconds. Measure Git runtime, queue delays and UI response independently.

Use the **LockRefreshFix** build as the comparison baseline. It already checks files asynchronously in groups of 32, compares lock IDs with sets, summarizes more than five additions or releases per direction, and yields between 512-event SQLite transactions. An isolated Electron run with synthetic server data, temporary files and real SQLite processed 9,000 replacements in 638 ms with a 265 ms maximum timer gap. That experiment excluded the renderer, live LFS and Unreal. The 8,948 status entries in the log do not establish a lock count.

## Implementation sequence

1. Add diagnostics (8) and capture the baseline before changing scheduling.
2. Implement watcher pacing (1) and foreground scheduling (4). Test them separately and together.
3. Bound renderer work through list virtualization (2), progress batching (3) and status reconciliation (5).
4. Reduce repeated lock checks (6). Move history work off the main thread (7) if profiling still attributes material pauses to SQLite.
5. Repeat the full matrix on the packaged candidate. Keep each optimization independently reversible during testing.

### Automatic large-repository mode

Track pressure per repository and session. Start with these tunable thresholds.

| Signal | Proposed behavior |
| --- | --- |
| At least 5,000 changed paths or locks | Use bounded rendering and indexed lookups while the list is large. |
| At least 500 watcher events in 2 seconds, or two consecutive scans over 2 seconds with pending edits | Enter burst mode and pace automatic work. |
| Five seconds without local edits | Reconcile the final dirty generation. Leave burst mode after successful reconciliation. |
| Refresh fails or the app loses watcher coverage | Keep the last good data visible, mark it stale and retry with bounded backoff. Allow manual refresh. |

A large, idle change list must not keep background work suspended. While updates are pending, show the last successful refresh time and a short status such as “Unreal is updating files” only when the source is known. Otherwise use “Updating changes”. Keep navigation available and show why an action is waiting. Respect existing performance settings, repository gates and ownership checks.

## Eight changes

### 1. Pace file-watcher refreshes — Critical

**Where** — [WatcherService](../electron/services/WatcherService.ts), [repoStore](../src/stores/repoStore.ts), [AppShell](../src/components/layout/AppShell.tsx).

The watcher already debounces events and the store merges overlapping refresh requests. Continuous edits can still start the next expensive scan immediately after the previous one finishes.

- Assign local edits a monotonically increasing generation. Capture it when a scan starts. Only a successful scan can cover that generation. Keep one pending refresh for later edits.
- During bursts, wait for two seconds of quiet or a ten-second maximum wait while the gate is free. Space automatic scans by at least two seconds after completion. Respect longer user-selected delays. Give manual refresh a direct route through the gate.
- Keep remote-ref events separate. Index, HEAD, merge state, directory renames and uncertain paths require the appropriate broader refresh. Reconcile after resume, overflow or missed events. Drop callbacks from old repository sessions.

**Pass** — S1 and S4 show at most one active status scan and one pending automatic request per repository. With fast scans and continuous high pressure, run at most seven automatic scans per minute plus final reconciliation. A single quiet edit retains normal debounce timing.

### 2. Render visible rows in Changes and Locked Files — Critical

**Where** — [FileTree](../src/components/changes/FileTree.tsx), [LockedFilesPanel](../src/components/locks/LockedFilesPanel.tsx).

Both panels map entire lists into React rows. Build a flat model of visible folders, headers and files. Mount the viewport plus about ten rows on each side. Measure variable-height content or give it an explicit layout. Preserve the scroll anchor during refresh.

- Key rows by repository, section and path or lock ID. A path can have both staged and unstaged changes.
- Keep selection, expansion, focus and context-menu targets in the model. Scroll a keyboard target into view before focusing it. Apply Select All, range selection and bulk operations across the full eligible result set.
- Include owner groups, filtered searches, collapsed folders, long paths, resizing and keyboard navigation. Expose list size and row position to assistive technology.

**Pass** — S2 mounts at most the visible rows plus 40 extra rows per scrolling list, excluding fixed controls. Selection survives scrolling away and back. Off-screen, hidden and locked-by-other files follow existing selection and staging rules.

### 3. Batch bulk-operation progress — Critical

**Where** — [LockService](../electron/services/LockService.ts), [operationStore](../src/stores/operationStore.ts), [LockedFilesPanel](../src/components/locks/LockedFilesPanel.tsx).

Each step currently filters and copies the step list. The panel repeatedly searches steps and results for each file. This grows expensive as the batch expands.

- Coalesce intermediate updates by repository, operation ID and step ID before IPC. Flush at most every 100 ms. Send cancellation, errors and completion promptly. Apply sequence numbers so late updates cannot reopen a finished task.
- Use indexed outcomes and counters for completed, failed, skipped and pending files. Virtualize details and preserve exact error text and retry targets. Retry only unresolved items after validating current ownership.
- Keep the existing bounded LFS worker count. Use one final authoritative refresh after workers drain. Reconcile uncertain outcomes after cancellation before offering a retry.

**Pass** — S3 limits ordinary progress to ten batches per second per operation. Every requested path has one final outcome. A stale event cannot reset progress, hide a failure or re-enable an unsafe action.

### 4. Prioritize interactive operations — High

**Where** — [repo-gate](../electron/util/repo-gate.ts), [dugite-exec](../electron/util/dugite-exec.ts), [TopBar](../src/components/layout/TopBar.tsx).

The repository gate already favors waiting writers and can preempt eligible reads. Classify work before admission so optional background jobs cannot continually refill the queue.

- Prioritize manual requests over pending periodic scans, forecast checks and optional previews. Join a compatible Fetch already running for the same repository and account. Display queued, running and refreshing phases separately.
- Preserve ordering for mutations and mandatory safety checks. Never interrupt a write, conflict resolution, permission repair or an external Unreal process. Only preempt reads already classified as safe. Keep other repositories independent.
- Age deferred tasks and resume one coalesced refresh when the foreground operation finishes, fails or is cancelled. Keep Fetch scoped to refs unless a local change independently requires status.

**Pass** — S4 shows immediate feedback and starts eligible manual work within 500 ms of the gate becoming available. No duplicate fetch, overlapping mutation, starvation or stuck busy state.

### 5. Reuse unchanged status data — High

**Where** — [repoStore](../src/stores/repoStore.ts), [FileTree](../src/components/changes/FileTree.tsx), [GitService](../electron/services/GitService.ts).

The current store preserves the previous array when the whole snapshot matches. A single changed entry can replace the entire array.

- Reconcile by exact Git path and all displayed status fields, including original rename path and both index and working-tree state. Reuse unchanged objects and unaffected folder summaries. Preserve Git ordering and case-sensitive identities.
- Initially keep authoritative Git scans. Measure renderer savings separately. Consider path-limited reads only for known file edits after proving parity. Fall back to full scans for ambiguous renames, directory changes, conflicts, index changes, overflow and final reconciliation.
- Refresh previews for content changes even if a file remains marked modified. Reject late snapshots after switching repositories.

**Pass** — S5 preserves unchanged row identities, updates affected ancestors and matches independent Git output exactly. Repeated edits to a modified asset refresh its preview.

### 6. Avoid redundant lock checks — High

**Where** — [LockService](../electron/services/LockService.ts), [lockStore](../src/stores/lockStore.ts), [unlock-permissions](../electron/util/unlock-permissions.ts).

Reuse recent local file metadata for display when the server lock identity, ownership and watcher generation match. Scope the bounded cache by worktree and account. Start with a 30-second lifetime and a 50,000-entry cap. Spread expiration across batches.

- Invalidate affected paths on edits, unlock, relock and permission changes. Clear on account switch, checkout, watcher overflow or resume after lost coverage. Treat access errors separately from missing files.
- Continue fresh server verification for staging, unlock and ownership-sensitive operations. Preserve verified owned-file permission repair. A failed list keeps the last known snapshot marked stale. Retain self-unlock suppression and confirmation of external ownership loss.
- Avoid rebuilding unchanged lock rows and PR overlays. Index real paths before combining overlays.

**Pass** — In S6, a repeat poll within the cache lifetime skips at least 90% of eligible unchanged local metadata checks. All injected ownership changes, permission repairs and missing files resolve correctly. No false release alerts.

### 7. Isolate database work — Medium

**Where** — [HeatmapService](../electron/services/HeatmapService.ts), [database](../electron/db/database.ts), [migrations](../electron/db/migrations.ts).

Profile the existing 512-event batches first. If SQLite still causes pauses above the responsiveness budget, move history writes to a dedicated worker compatible with packaged Electron and its native SQLite module.

- Give the worker its own connection. Complete schema migration once before accepting writes. Preserve WAL, event ordering, timestamps and existing lock identity deduplication. Keep history queries consistent with acknowledged writes.
- Bound in-flight batches and pause submission at capacity. Acknowledge only committed data. Test busy timeouts, worker restart, replay and clean shutdown. Surface persistent history failures separately from successful Git actions.
- Compare worker startup, memory and write throughput with smaller main-thread transactions. Adopt the worker only if measured responsiveness improves without losing history.

**Pass** — S7 accounts for every unique event after restart and replay. No duplicate history, unbounded queue or UI wait on a busy database. Document the durability boundary for an abrupt process kill.

### 8. Trace responsiveness end to end — Medium, implement first

**Where** — [status-telemetry](../electron/util/status-telemetry.ts), [main process](../electron/main.ts), [AppShell](../src/components/layout/AppShell.tsx), [operationStore](../src/stores/operationStore.ts).

- Assign a correlation ID from click through IPC, gate admission, process start, exit, reply and next paint. Use monotonic durations within each process. Separate network time, Git execution, queue wait and UI delay.
- Sample main-loop delay, renderer long tasks, frame gaps, mounted rows, status scans, watcher counts, IPC batches, lock metadata checks, database queue depth, CPU and memory. Include operation type, counts and build identity.
- Aggregate in memory and flush bounded summaries asynchronously. Exclude tokens, command arguments, asset contents and raw paths. Provide a diagnostic export covering the last slow operation.

**Pass** — S8 identifies the injected source of each delay. Diagnostics add less than 5% to median workload duration across paired runs and stay bounded during the soak test.

## Stress-test protocol

### Environment and controls

Use disposable local repositories, a local bare Git remote and a controllable LFS fixture. Use synthetic assets and test identities. Keep tests headless or on a secondary monitor. Never run generated mutations, force unlocks or failure injection against INFERIUS or the team's server.

Record build hash, dirty diff identifier, Windows version, Git/LFS versions, CPU, RAM, disk, power mode, app performance settings, viewport and fixture seed. Compare the baseline and candidate on the same machine and storage. Use a fresh app profile and restore the same repository snapshot before each run. Keep diagnostics identical for both builds or use the same external probe.

| Tier | Changed Git paths | Independent lock-list size | Purpose |
| --- | ---: | ---: | --- |
| Control | 100 | 100 | Catch slowdowns in ordinary work |
| Large | 10,000 | 10,000 | Approximate the reported working-tree scale |
| Very large | 25,000 | 25,000 | Check scaling and sustained activity |
| Extreme | 50,000 | 50,000 | Find memory, queue and rendering limits |

Run change-only, lock-only and combined variants. For isolated variants keep the other dimension at 100. At each tier create a committed tree with at least twice the target path count. Use nested Content folders, external actor paths, spaces, Unicode, long supported paths, .uasset and .umap files and a small text subset. Use small deterministic bytes for scale. Run an additional representative LFS payload sample to separate transfer cost from file count.

Target 50% modifications, 15% additions, 15% deletions, 10% renames and 10% untracked entries. Include staged, unstaged and partially staged text changes. Count a rename as one logical entry when Git detects it. Record actual counts from Git and tune the fixture before timing. Split locks between two owners, include missing files and keep lock count independent of modified paths.

### Repeatable run

1. Capture a cold launch and idle sample for 30 seconds. Open Changes, then Locked Files. Record initial population time and baseline memory.
2. Apply the fixture over 60 seconds in deterministic bursts. At seconds 5, 20 and 45 request Fetch while navigating, scrolling and selecting rows. Advance the local remote from a second clone so at least one Fetch updates a ref.
3. Keep collecting input-to-paint samples every 250 ms. Stop writes and record time to the last correct snapshot. Capture independent truth after the workload is quiet.
4. Run the fault scenarios below from clean snapshots. Record a separate cold run and at least five warm runs per build and tier, alternating build order. Report median and worst run. Compute p95 from the individual interaction samples. Retain failures and timeouts.
5. Run a 30-minute combined soak at 25,000 paths with repeated edit, idle, lock and unlock cycles. Finish with the 50,000-path recovery case. Compare idle memory and pending work after each cycle.

### Scenarios and correctness checks

| ID | Exercise | Required evidence |
| --- | --- | --- |
| S1 | Replay a 32,283-event burst, then continuous writes. Inject 12-, 21- and 22-second scans. Edit once during the final scan. | Scan timeline, dirty generations, final edit present, no overlapping status scans. |
| S2 | Scroll both panels end to end, filter by owner, collapse folders, resize, range-select across screens and stage an eligible subset. | Mounted row count, frame gaps, selection IDs and exact staged paths. Verify both owners and mixed staged states. |
| S3 | Simulate bulk progress at every tier with 5% failures, delayed and duplicated events, cancellation halfway and retry. Also run 40 real local LFS unlocks. | IPC rate, exact outcomes, successful files excluded from retry, retained permissions and unchanged asset bytes. |
| S4 | Trigger manual Fetch during an auto-fetch, a slow scan and an exclusive write. Delay the remote for 60 seconds, cancel, retry, then switch repositories. | One compatible subprocess, accurate phase and cancellation, gate release, correct remote tip, no stale cross-repository state. |
| S5 | Change one file, then 1% of paths. Include delete/recreate, case-only rename, conflict, folder move, overflow and resume. | Object reuse counts, correct previews and exact snapshot parity after each quiet period. |
| S6 | Repeat identical lists, replace IDs on the same path, change owner, mark an owned file read-only, remove a file, switch account, fail a poll and recover. | Local stat counts, server verification, correct ghost flags, no spurious releases and one confirmed external-loss alert. |
| S7 | Replay 9,000 additions and 9,000 releases, then 50,000 replacements. Inject duplicate events, busy database, worker interruption and restart. | Compare unique lock IDs and event kinds, durations, queue high-water mark and committed rows after replay. |
| S8 | Inject separately a delayed Git child, gate wait, main-thread stall, renderer stall and slow history write in a test build. | Export attributes each delay to the correct phase. Compare diagnostics enabled and disabled. Inspect export for sensitive data. |

For Git truth, capture `git status --porcelain=v1 -z --untracked-files=all` as raw bytes. Parse NUL-delimited paths and both rename fields. Compare index and working-tree codes, original paths and untracked entries. Verify staged paths with `git diff --cached --name-status -z`. Compare fetched refs with the fixture remote and lock ownership with the fixture ledger and `git lfs locks --verify --json`. Exclude synthetic PR overlays from server counts. Hash untouched fixture assets before and after operations.

### Proposed release gates

| Measure | Target at every tier |
| --- | --- |
| Click or key to visible feedback | p95 at most 150 ms, maximum 500 ms during normal stress |
| Main process and renderer | No unexplained pause over 500 ms. Track each process separately. |
| Scrolling | p95 frame gap at most 33 ms during active scrolling |
| Final state | Exact Git and lock parity. Start reconciliation within 5 seconds of quiet once eligible. Publish within 2 seconds of the last required response. |
| Fetch | Show queued or running state within 150 ms. Report remote time separately. Every completion, failure and cancellation clears busy state. |
| Memory and backlog | After warm-up, final idle memory within 20% of the first comparable idle cycle. No sustained growth across five cycles. No orphan tasks or pending history after drain. |
| Ordinary repositories | Median control workload no more than 10% slower than baseline |
| Safety | Zero lost edits, unauthorized unlocks, incorrect staging, duplicate history or cross-repository updates |

Exclude deliberate injected stalls only from the corresponding latency budget. Still verify responsiveness of unaffected processes, correct diagnosis and recovery. A faster result with incorrect final state fails the run.

### Existing checks and sign-off

Run the main and renderer TypeScript checks. Extend the existing Playwright suites for [status telemetry](../tests/status-telemetry.spec.js), [sync performance](../tests/sync-performance.spec.js), [repository gates](../tests/gate.spec.js), [Fetch](../tests/fetch-stability.spec.js), [bulk unlock](../tests/bulk-unlock.spec.js), [polling](../tests/medium-p2-integrations.spec.js) and [history](../tests/medium-p3.spec.js). The multi-tier fixture generator, UI probes and fault injector are planned test work.

For final acceptance use a disposable copy of an Unreal project with isolated remotes. Run Fix Up Redirectors in the editor while using the packaged app. Check navigation, Fetch, final file state and lock ownership. Record the editor version and actual changed counts. Keep this acceptance result separate from synthetic timings.

Record one result per build, tier, scenario and repetition.

| Build / seed / run | Tier / scenario | Input p95 / max | Main / UI max gap | Scans / IPC rate | Fetch wait / Git time | Settle time / memory | Parity / outcome | Trace |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Pending | | | | | | | | |

Attach the baseline and candidate traces, regression output and failing seeds. Mark unrun scenarios pending. Record which changes met their budgets, which need tuning and whether the database worker justified its cost.
