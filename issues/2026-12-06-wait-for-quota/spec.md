# Runs that wait for provider quota — WAIT_FOR_QUOTA

Date: 2026-12-06. Driver: operator request after that night's incident on
the production host. Four runs — `github-failure-fix`,
`merge-conflict-fix`, `pr-rework` and `pr-verify` — failed between 20:16
and 20:22 UTC with `UnexpectedHandlerError`, each refused by the Z.AI
Coding Plan once its five-hour allowance ran out: "Usage limit reached for
5 hour. Your limit will reset at 2026-12-06 06:14:06", an instant the
provider states in Singapore time, eight hours ahead of UTC. The refusal
was the account's quota, not a verdict on the work, and the engine recorded
it as a handler defect: four PR chains dead-ended until a person restarted
them. Direction: "add a feature WAIT_FOR_QUOTA so that we essentially put
the job in pending until quota are back, instead of failing", with the
note that the message is that provider's and that other providers say it
differently.

## Intent

A run whose model provider refuses a request because the account's quota
is exhausted is parked, not failed, and is started again once the quota is
expected back — on the same run, so the event chain it belongs to waits
for it and nothing downstream is lost. The operator has nothing to do; the
operator is told; and a quota that never returns still ends as a failure
that is noticed.

## Naming conventions

`RunState` gains `WAIT_FOR_QUOTA`, beside `WAIT_FOR_OFFPEAK`. The record
of the wait is `QuotaWait` (`domain/entities/quota-wait.ts`), on the run
as `quotaWait`: `resumeAt` (the next attempt), `resetAt` (the instant the
provider stated, or null), `since` (the first park), `attempts`,
`providerId` and `message`. The error a handler or the runner surfaces is
`ModelQuotaExhaustedError`; the port that reads the provider's words is
`ModelQuotaSchedule`, over a `ModelQuotaRefusal`; its adapter is
`ProviderModelQuotaSchedule`, configured by `QuotaResetGrammar`s
(`KNOWN_QUOTA_RESET_GRAMMARS`). The runs are woken by
`QuotaWaitScheduler` and announced as `run.quota_wait` (producer
`concord.run-quota`, emitted by `RunQuotaWaitEmitter`). The bounds are
`DEFAULT_QUOTA_WAIT_TIMEOUT_MS` and `DEFAULT_QUOTA_RETRY_INTERVAL_MS`. The
API's `RunDto` gains `quotaWait` (`QuotaWaitDto`); the `runs` table gains
a nullable `quota_wait` column; the Telegram notifier gains the config key
`notifyRunQuotaWait`. No environment variable or CLI command is added:
there is nothing to configure for the wait to work.

## Contracts

**Recognition.** A prompt turn whose final assistant message carries
OpenCode's `provider.quota` error ends the attempt with a
`ModelQuotaExhaustedError` carrying when to try again. OpenCode
classifies a provider's refusal itself and the same way for every
provider, so the type is what recognizes one; the message beside it is the
provider's own words. The runner hands the error up intact — it is neither
retried within the attempt nor wrapped — and ends the session and the
server as it does for any end of a run. The dispatcher parks the run
whether the handler let the error propagate or flattened it into a
failure message: the error's message is a format `fromMessage` reads back.

**When to try again.** A delay the provider stated comes first. Otherwise
a grammar of that provider reads the reset time out of the message, in the
zone the provider states it in; the Z.AI plans (`zai-coding-plan`,
`zhipuai-coding-plan`, `zai`, `zhipuai`) state it in Singapore time.
Otherwise — no grammar, no stated time, or one already past — the run is
retried after `DEFAULT_QUOTA_RETRY_INTERVAL_MS` (five minutes).

**Parking.** `RUNNING → WAIT_FOR_QUOTA` records a `QuotaWait` whose `since`
is the run's first park and whose `attempts` count this park. A parked run
has not finished: its completion hook does not run, its worktree stays
with it, it holds no abort handle, and its execution timeout does not run.

**Resuming.** At `resumeAt` the scheduler re-drives the run on the
detached track: the handler starts again on the same run, with its
execution timeout whole again, and finds its worktree as it left it. The
run then finishes, or parks again. A resume that finds the consumer
disabled leaves the run parked and looks again a minute later; one that
finds it gone fails the run.

**The bound.** A run may wait `DEFAULT_QUOTA_WAIT_TIMEOUT_MS` (a day) in
total, counted from `since`. A park never schedules a resume past the
deadline; the attempt that finds the deadline spent fails the run as
`ModelQuotaExhaustedError`, naming the provider's message, and that
failure goes through the completion hook like any other.

**Abort and restart.** Aborting a parked run ends it where it stands and
runs the completion hook — a run parked for quota has run its handler and
may hold a worktree. Restarting a quota-parked run retires the parked run
and dispatches a fresh one, so the work is never done twice by the parked
run waking next to the fresh one. Both hold for `WAIT_FOR_OFFPEAK` as
before, except that an off-peak park never ran a handler, so the hook
finds nothing.

**A restart of the process.** `WAIT_FOR_QUOTA` is not an interrupted
state: the reconciler leaves it alone, and the scheduler reads every
parked run when it starts and wakes each at the instant recorded on it,
or at once when that instant passed while the process was down.

**Announcing.** The first park of a run emits `run.quota_wait` with the
wait's record; a later park emits it only when the provider named a new
instant. The Telegram notifier rule matches the event and posts it, with
until when the run waits, to the configured chat, unless
`notifyRunQuotaWait` is `false`.

**Compatibility.** `AbortRunInteractor` takes the `RunDispatcher` where it
took an observer: the dispatcher ends a parked run. `V2HttpApi.prompt`
takes the runner's options, as `OpencodePromptClient.prompt` always has.

## Architecture

The domain owns the state, the record, the error and the decision to park.
`Run` knows the transitions; `RunDispatcher` recognizes the error, bounds
the wait and parks or resumes; nothing in the domain knows OpenCode, a
time zone or a timer. `ModelQuotaSchedule` is the port through which the
domain asks when a provider's quota returns; `ProviderModelQuotaSchedule`
answers it from a table of grammars, with the zone conversion of
`instantOfZonedWallClock` — extracted from `IntlPeakSchedule`, which now
uses the same function. The opencode client recognizes the refusal and
throws the domain's error. `QuotaWaitScheduler`, an infra adapter and a
lifecycle observer, owns the timer. `RunQuotaWaitEmitter` turns the park
into an event; the notifier is an ordinary consumer. The run's record
travels through `RunV1` and a JSON column, as its failure does.

## Approach

Tests first, in the engine's suite. The state machine's transitions; the
error's format read back, flattened and otherwise; the dispatcher's park,
resume, re-park, bound, disabled and missing consumer, detached resume,
abort and restart; the reconciler leaving the state alone; the scheduler's
one timer, early fire, re-arming, restart recovery, disabled consumer and
close; an app parking a run and finishing it once the quota returns, and
resuming a run parked by an earlier process; the announcement and when it
is repeated; the schedule reading the Z.AI message in Singapore time, a
stated delay, an unknown provider, no stated time and an impossible one;
the zone conversion across daylight saving time; the real HTTP client
against a scripted server for each kind of refusal; the runner handing the
error up and still ending the session; the SQLite round trip and the
migration of a legacy table; the API's DTO; the Telegram rule, message and
switch; the badge and the run page.

## Appendix

*Park and start again, rather than keep the session alive.* Keeping the
run's OpenCode server and session through a wait of hours would hold a
process and a worktree per parked run and need the session to be resumed
across a restart of Concord; a new execution of the handler on the same
run needs neither, and is what a restart of a run already does. What the
first attempt committed or pushed is on the branch; what it left
uncommitted is in the worktree it finds again.

*A message the dispatcher can read back.* Handlers wrap a thrown cause
inconsistently, and several in the deployment flatten it into a message,
as the model stall had met before. The error's message carries the next
attempt, the stated reset and the provider, so nothing is lost either
way; the class alone writes and reads the format.

*The bound is the dispatcher's, not the runner's.* How long to wait
between two attempts belongs with the provider's words; how long a run may
wait in total is a property of a run. A day covers the longest window a
provider states in practice, and what exceeds it is reported.

*The timer is one.* Every parked run shares the scheduler's single timer
for the earliest instant among them, as the off-peak scheduler does for
its boundary. A park never queries the provider, so runs waking together
cost what their executions cost.

*The spec pool is a deployment's.* A run parked for quota is not
`RUNNING`, so a deployment that counts running runs to decide idle must
count it too; that is said to the deployment, not decided here.
