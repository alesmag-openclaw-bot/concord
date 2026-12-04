# Run-input form images — screenshots in ask_question

Date: 2026-12-02. Driver: operator request (same-day session). The
`ask_question` tool parks a run in `PENDING_INPUT` and renders a form:
context Markdown, a prompt, and fields. When the question is about
something visual — a mock variant, a rendered layout, a UI state — the
agent has no way to show it. It can only describe the visuals in text,
and the operator answers a question about pixels without ever seeing
them. This spec gives forms images: the agent attaches screenshot files
to the question, the server inlines them, and the operator sees them
rendered in the form.

## Intent

An agent calling `ask_question` may attach images to the question. Each
image is a file path plus an optional label. The server reads the files,
validates them, and embeds them as data URLs in the form, so they travel
with the form through persistence, the API, and the dashboard, and the
form renders them with their labels between the context and the prompt.
The canonical use is choosing between options: the agent takes a
screenshot of each candidate (for example each mock variant rendered in
headless Chromium) and labels them, and the operator picks by looking at
the actual rendering rather than reading prose.

## Naming conventions

The domain type is `FormImage`, a `{ label, dataUrl }` pair, exported
from `domain/entities/run-form.ts` alongside the field types.
`FormDefinition` and `RunForm` gain a `images` property. The tool-side
input shape stays path-based: the `ask_question` JSON-Schema gains an
`images` array of `{ path, label? }` objects. The new infra module that
turns path specs into embedded images is
`infra/adapters/opencode/run-form-image-reader.ts`, exporting
`readFormImages` and `FormImageSpec`. The size guards live there as the
constants `MAX_FORM_IMAGE_BYTES` and `MAX_FORM_IMAGES_TOTAL_BYTES`. No
new ports, exceptions, tables, migrations, environment variables, or API
routes are introduced.

## Contracts

The tool contract. `ask_question` accepts an optional `images` array
alongside `prompt`, `context`, and `fields`. Each entry is an object with
a required `path` string and an optional `label` string. Paths are
resolved relative to the run's working directory — the directory the
runner spawned the OpenCode server in, which is the agent's own checkout
or worktree — so an agent that saved a screenshot to
`mock-variant-a.png` in its working directory can pass exactly that
relative path. Absolute paths are accepted as-is. When `images` is
omitted or empty the call behaves exactly as before.

The validation contract. Every entry must have a non-empty `path`; the
label defaults to the empty string when omitted. The file must exist, be
a regular file, and carry a recognized image magic signature (PNG, JPEG,
GIF, or WebP); a file whose signature is not one of these is rejected
with a named error naming the path. Each file must be at most
`MAX_FORM_IMAGE_BYTES` (two mebibytes) and all files of one call at most
`MAX_FORM_IMAGES_TOTAL_BYTES` (eight mebibytes) after base64 encoding;
these caps keep a pathological call from bloating the form row and the
API response, while a 1280-pixel full-page PNG screenshot — typically
fifty to five hundred kilobytes — fits many times over. A violation of
any validation rule fails the whole tool call with the error surfaced to
the agent as an `isError` result, before any form is created; a failed
attachment never consumes an input round.

The form contract. `FormDefinition.images` is a readonly array of
`FormImage` — label plus data URL — produced by the server from the path
specs; agents never send data URLs. The `RunForm` entity carries the
images; the form DTO exposes them as `images: { label, dataUrl }[]`; the
dashboard renders each image with its label between the context block
and the prompt. Answered forms keep their images, exactly as they keep
their context. The `run.input_requested` event payload is unchanged:
events are notifications, the images travel with the form, and consumers
that need them fetch the form by id — the payload staying lean is what
keeps multi-megabyte images out of the event store and every consumer
dispatch.

## Architecture

The reading and inlining of images is an infrastructure concern: the
per-run MCP server runs in the engine process, on the same host as the
agent's checkout, and it already owns translating the agent's tool call
into a domain `FormDefinition`. `RunInputMcpServer.handleToolCall`
parses the `images` specs (path resolution and shape validation), then
`readFormImages` reads each file, sniffs the signature, enforces the size
caps, and produces the `FormImage` list, which flows into the definition
handed to `RequestRunInput.request`. The domain gains only the
`FormImage` type and the `images` property on `FormDefinition`, `RunForm`
validation, and the constructor parameter — pure data, no I/O. The
request interactor stores the images on the form it creates and passes
them through to persistence unchanged. `FormV1` stores the images inside
the existing `definition` JSON as an optional `images` array, so rows
written before this change — which lack the key — load with an empty
list; the mapper is the version boundary and the row version stays `v1`.
The API DTO mapper copies the images through. The UI types gain the
`FormImageDto` shape and `run-form.vue` renders the figures. The runner
passes its spawn directory into `RunInputMcpServerOptions` so relative
paths resolve against the agent's working directory.

```
packages/concord/src/
├── domain/
│   └── entities/
│       └── run-form.ts                 # modified: FormImage, images on definition/form
└── infra/adapters/
    ├── opencode/
    │   ├── run-input-mcp-server.ts     # modified: images in schema, parsing, inlining call
    │   ├── run-form-image-reader.ts    # new: path specs -> embedded FormImage list
    │   └── opencode-sdk-runner.ts      # modified: pass directory into the MCP server options
    ├── api/
    │   └── api-dtos.ts                 # modified: images on RunFormDto
    └── stores/sqlite/dto/
        └── form-v1.ts                  # modified: optional images in stored definition

packages/ui/src/
├── infra/types.ts                      # modified: FormImageDto, images on RunFormDto
└── components/run-form.vue             # modified: render images between context and prompt
```

## Approach

The work is test-first. The run-input MCP server tests are extended with
the parsing and validation of `images` — shape errors, missing files,
wrong magic signature, per-image and total size caps, relative-path
resolution against the run directory — asserting every failure returns
an `isError` result without creating a form, and a valid call produces a
definition whose images carry data URLs with the sniffed MIME type. The
image reader gets its own test matrix over real temporary files. The
request-run-input interactor test asserts a definition with images
yields a persisted form with the same images and an unchanged event
payload. The DTO round-trip tests (FormV1 and the API mapper) gain
images-present and images-absent rows, the absent case pinning
backward-compatible loading. The UI component test renders a form with
two labelled images and asserts both `img` elements and captions appear
between context and prompt. The wiring test extends the existing
end-to-end park-and-resume scenario with a fake runner that attaches one
image file, asserting the parked form carries the image and the answers
resume the run. After the tests, the scaffolding and implementation land
per the file list above, and the whole suite runs green.

## Appendix

**Data URLs, not an asset endpoint.** The alternative was serving images
from a new route (`GET /api/runs/:id/forms/:formId/images/:n`) backed by
a file or blob store. That path drags in an asset store, a new route,
and an authentication problem: the dashboard's API client authenticates
every request with signed headers, but an `img` tag cannot send headers,
so the route would need cookies or signed query URLs — new auth surface
for zero functional gain. A data URL rides the existing form DTO through
the existing route with the existing auth, and a bounded image budget
keeps the payload honest. The audit trail also benefits: the persisted
form is the complete question, self-contained forever.

**The event payload stays image-free.** The `run.input_requested` event
is dispatched to every matching consumer and persisted in the event
store; carrying megabytes of base64 through both would bloat storage and
every dispatch for a field no consumer reads. The form — which the
dashboard already fetches by id — is the image carrier. This is the same
split the event already makes for answers: they live on the form, not
the event.

**Path-based input, server-side inlining.** The agent sends file paths
rather than base64 in the tool call: the MCP payload stays small, the
server validates what actually exists on disk, and the agent cannot
smuggle an arbitrary data URL past signature sniffing. The constraint —
the engine process must be able to read the path — holds for every
current deployment, where the per-run MCP server and the agent's
worktree share the host and the user.

**Optional array, additive version.** The stored definition gains
`images` as an optional key inside the existing `v1` JSON, and the
mapper defaults it to empty for old rows. A `v2` row shape would force a
migration path for a purely additive field; the version boundary is the
mapper, and it keeps both shapes loadable.

**Size caps as guards, not policy.** The caps (two mebibytes per image,
eight per call) exist so a malformed or malicious call cannot balloon
the form row and the forms API response; they are deliberately far above
any reasonable screenshot, and an agent that legitimately needs more
visuals attaches links in the context Markdown instead.
