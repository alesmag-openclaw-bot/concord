# Worktree garbage collection — conflicted orphans, orphan directories

Date: 2026-12-02. Driver: operator request during the same-day disk
cleanup. The startup worktree garbage collector exists, but on the
machine it runs on it leaves two classes of stale worktrees behind
forever: worktrees whose checkout holds unresolved merge conflicts (the
collector's stash-then-remove policy dead-ends — `git stash push`
refuses unmerged paths, so the collector logs a warning and keeps the
worktree at every restart, indefinitely), and worktree directories that
have lost their git registration (they are invisible to the collector,
which only inspects the paths `git worktree list` reports). Both classes
were observed live: a sixty-two-day-old conflicted checkout and a
multi-gigabyte unregistered directory from August, both still sitting on
disk while every restart's collection passed them by.

## Intent

The garbage collector collects both classes. A conflicted orphan is
rescued — its conflict state is committed onto its branch, preserving
every file exactly as the conflict left them, before the checkout is
removed — and an unregistered worktree directory under the configured
worktrees root is inspected and collected by the same age and safety
policy as registered worktrees. The collector's promise is unchanged:
after it runs, no worktree under the configured root is older than the
age threshold except those it explicitly refused to touch for a logged
reason, and no removal ever destroys work that was not first preserved.

## Naming conventions

The rescue path adds no new module: it is a fallback inside
`GitWorktreeManager.safeRemove`, and its commit message prefix is
`concord-worktree-cleanup: rescue commit of conflicted worktree`, the
same prefix family the stash path already uses. The orphan-directory
scan lives in `WorktreeGarbageCollector` behind a new private method;
`SafeWorktreeRemovalOutcome` gains a `rescued` boolean (true when the
conflict-commit path ran) beside the existing `stashed` flag, and
`WorktreeGcSummary` gains a `rescued` counter. No new ports, exceptions,
tables, or environment variables are introduced.

## Contracts

The `safeRemove` contract is widened in one branch. Today, for a dirty
worktree it stashes (preserving the work on the shared stash) and
removes, and when the stash fails it skips with the failure reason. From
this change, when the stash fails and the worktree holds unresolved
conflicts — the state in which `git stash push` cannot work by design —
`safeRemove` instead stages everything (`git add -A`) and commits onto
the worktree's checked-out branch with the rescue message, then removes
the worktree. The commit preserves the conflicted files verbatim,
conflict markers included; the branch — local, never pushed by the
collector — keeps the state recoverable exactly as a stash entry would.
A worktree that is dirty without conflicts, whose stash still fails,
keeps today's behavior: skip with the reason, never destroy. The
outcome object reports `status: "removed"` with `rescued: true` when the
rescue-commit path was taken.

The orphan-directory contract. The collector, per repository entry,
scans the configured worktrees root for directories that contain a
`.git` file — the linked-worktree marker — but are not present in
`git worktree list` output, and applies the same policy to them as to
registered worktrees: only directories strictly under the root, never
the primary checkout, only past the age threshold, removal through
`safeRemove` (so a dirty orphan is stashed, a conflicted orphan
rescued). Directories under the root without a `.git` file are not git
objects and are left untouched; plain stale directories are an
operator's manual cleanup, not a git-policy decision. The summary
counts orphan-directory inspections and removals together with
registered worktrees.

The periodicity contract is deployment policy and stays out of the
engine: the composition that already runs the collector at startup
gains a repeating schedule for it. This repository provides the
collect-on-demand method it already has; nothing in the engine starts a
timer.

## Architecture

Both changes harden existing infrastructure; neither touches the domain.
`GitWorktreeManager.safeRemove` gains the conflict-detection and
rescue-commit branch, and `WorktreeGarbageCollector.collect` gains the
orphan-directory scan: reading the root's entries, joining with the
registered-path set, and treating the difference as candidates. The
collector already resolves the repo entry's local and worktrees roots;
the scan reuses those. The `.git`-file marker check is a stat, not a git
invocation. Age and `safeRemove` semantics — including never throwing
and logging every skip — apply unchanged.

```
packages/concord/src/infra/adapters/git/
├── git-worktree-manager.ts        # modified: conflict detection + rescue commit in safeRemove
└── worktree-garbage-collector.ts  # modified: orphan-directory scan, rescued counter
```

## Approach

Test-first, in the existing suites. The `safeRemove` tests gain: a
worktree with unmerged paths is rescue-committed and removed, with the
outcome reporting `rescued: true`; the rescue commit's tree contains the
conflicted file contents verbatim (asserted via `git show` after
removal); a stash failure on a non-conflicted worktree still skips; the
rescue path never pushes anything. The collector tests gain: an
unregistered directory under the root with a `.git` file and an old
mtime is removed through the same safe path; an unregistered directory
without a `.git` file is untouched; a young orphan directory is kept; a
registered-but-current worktree is never double-processed by the scan.
The existing summary assertions are extended for the `rescued` counter.
Then the implementation lands per the file list, and the full suite
runs green.

## Appendix

**Rescue-commit instead of skip.** The pre-change policy — stash or
keep — is sound for mergeable work and unsound for conflicts, where
"keep" means "keep forever": no future run of the collector can do
better, because stash will keep refusing. Committing the conflicted
state to the branch is the lossless equivalent of a stash entry: the
files, markers and all, are preserved on a ref that survives the
worktree's removal, discoverable by the same prefix a human greps the
stash list for. The branch is the natural home — it is the worktree's
own checked-out branch, local by construction, and a rescue commit
there is one more commit on a line that already exists, rather than a
new ref namespace.

**Scan the root, not just the registry.** `git worktree list` is the
registry of intended worktrees, but a force-removal that half-fails (the
half teardown `safeRemove` itself falls back to) leaves the directory
alive with stale or absent bookkeeping. The collector's job is the
configured root's hygiene, so the root's contents — filtered by the
`.git`-file marker, the same marker git uses to identify a linked
worktree — are the candidate set, not the registry. The marker check is
what keeps the scan conservative: a directory without it is not a
worktree and stays out of git's reach.

**Periodicity stays with the composition.** A timer inside the engine
would impose a cadence on every deployment; the engine already exposes
`collect()`, and cadence — daily, hourly, off-peak — is an operator
decision. The deployment that motivated this change wires the repeat in
its own composition, next to the startup call it already makes.
