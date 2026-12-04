import { describe, it, expect, beforeEach, afterEach } from "vitest";

import { OctokitGitHubClient } from "../src/infra/adapters/producers/github/octokit-github-client";
import type { RepoRef } from "../src/infra/adapters/producers/github/github-client";
import type { GitHubRetryOptions } from "../src/infra/adapters/producers/github/github-retry";

// Octokit reaches GitHub through the global fetch, which the adapter wraps in
// its request timeout. Swapping that function for a recording one drives the
// real client, its endpoint mapping and its error handling end to end, with
// no network connection.

interface CapturedRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: string;
}

/** Answers each captured request with a response, as GitHub would. */
type Responder = (request: CapturedRequest) => Response;

interface StubbedClient {
  readonly client: OctokitGitHubClient;
  readonly requests: CapturedRequest[];
}

const REF: RepoRef = { owner: "example-corp", repo: "app" };
const TOKEN = "test-token";
// Back-off of a millisecond, so a retried request does not slow the tests.
const FAST_RETRY: GitHubRetryOptions = { maxAttempts: 3, initialDelayMs: 1, maxDelayMs: 2, backoffMultiplier: 2 };
const LABELS_URL = "https://api.github.com/repos/example-corp/app/issues/42/labels";
const REMOVE_LABEL_URL = `${LABELS_URL}/spec-failed`;

function toHeaderRecord(headers: RequestInit["headers"]): Record<string, string> {
  const result: Record<string, string> = {};
  if (headers === undefined) {
    return result;
  }
  if (headers instanceof Headers) {
    headers.forEach((value, name) => {
      result[name.toLowerCase()] = value;
    });
    return result;
  }
  if (Array.isArray(headers)) {
    for (const [name, value] of headers) {
      result[name.toLowerCase()] = String(value);
    }
    return result;
  }
  for (const [name, value] of Object.entries(headers)) {
    result[name.toLowerCase()] = String(value);
  }
  return result;
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function stubGitHub(responder: Responder): StubbedClient {
  const requests: CapturedRequest[] = [];
  const stub = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const request: CapturedRequest = {
      method: init?.method ?? "GET",
      url: String(input),
      headers: toHeaderRecord(init?.headers),
      body: typeof init?.body === "string" ? init.body : "",
    };
    requests.push(request);
    return responder(request);
  };
  globalThis.fetch = stub as unknown as typeof globalThis.fetch;
  return { client: new OctokitGitHubClient(TOKEN, FAST_RETRY), requests };
}

/** Answers with the given statuses in order, and with 200 once they run out. */
function statusSequence(statuses: readonly number[]): Responder {
  let attempt = 0;
  return (): Response => {
    const status = attempt < statuses.length ? statuses[attempt] : 200;
    attempt += 1;
    if (status === 200) {
      return jsonResponse(200, [{ name: "spec-in-progress" }]);
    }
    return jsonResponse(status, { message: GitHubMessage[status] });
  };
}

const GitHubMessage: Record<number, string> = {
  403: "Resource not accessible by integration",
  404: "Not Found",
  503: "Service unavailable",
};

// Each test swaps the global fetch for a recording one; this puts it back.
// Octokit's bundled request-log plugin reports every failed request on
// stderr ("POST … - 404 with id UNKNOWN"): those lines are the scripted
// answers, not failures of the tests.
let originalFetch: typeof globalThis.fetch;

beforeEach(() => {
  originalFetch = globalThis.fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("OctokitGitHubClient — addLabels", () => {
  it("adds every label to the issue through one POST to the issue's labels endpoint", async () => {
    const { client, requests } = stubGitHub(() => jsonResponse(200, [{ name: "spec" }, { name: "spec-in-progress" }]));

    await expect(client.addLabels(REF, 42, ["spec-in-progress", "spec"])).resolves.toBeUndefined();

    expect(requests).toHaveLength(1);
    expect(requests[0].method).toBe("POST");
    expect(requests[0].url).toBe(LABELS_URL);
    expect(JSON.parse(requests[0].body)).toEqual({ labels: ["spec-in-progress", "spec"] });
    expect(requests[0].headers.authorization).toContain(TOKEN);
  });

  it("retries a transient 503 through the retry wrapper and resolves once a later attempt succeeds", async () => {
    const { client, requests } = stubGitHub(statusSequence([503]));

    await expect(client.addLabels(REF, 42, ["spec-in-progress"])).resolves.toBeUndefined();

    expect(requests).toHaveLength(2);
    expect(requests.every((request) => request.url === LABELS_URL && request.method === "POST")).toBe(true);
  });

  it("surfaces a 403 at once, without a retry", async () => {
    const { client, requests } = stubGitHub(statusSequence([403]));

    await expect(client.addLabels(REF, 42, ["spec-in-progress"])).rejects.toThrow(GitHubMessage[403]);

    expect(requests).toHaveLength(1);
  });

  it("surfaces a 404: only removeLabel treats it as a benign answer", async () => {
    const { client } = stubGitHub(statusSequence([404]));

    await expect(client.addLabels(REF, 42, ["spec-in-progress"])).rejects.toThrow(GitHubMessage[404]);
  });
});

describe("OctokitGitHubClient — removeLabel", () => {
  it("removes the label through one DELETE to the issue's label endpoint", async () => {
    const { client, requests } = stubGitHub(() => jsonResponse(200, [{ name: "spec" }]));

    await expect(client.removeLabel(REF, 42, "spec-failed")).resolves.toBeUndefined();

    expect(requests).toHaveLength(1);
    expect(requests[0].method).toBe("DELETE");
    expect(requests[0].url).toBe(REMOVE_LABEL_URL);
    expect(requests[0].body).toBe("");
    expect(requests[0].headers.authorization).toContain(TOKEN);
  });

  it("resolves when GitHub answers 404 because the label is not on the issue, so the removal is idempotent", async () => {
    const { client, requests } = stubGitHub(statusSequence([404]));

    await expect(client.removeLabel(REF, 42, "spec-failed")).resolves.toBeUndefined();

    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe(REMOVE_LABEL_URL);
  });

  it("retries a transient 503 through the retry wrapper and resolves once a later attempt succeeds", async () => {
    const { client, requests } = stubGitHub(statusSequence([503]));

    await expect(client.removeLabel(REF, 42, "spec-failed")).resolves.toBeUndefined();

    expect(requests).toHaveLength(2);
    expect(requests.every((request) => request.url === REMOVE_LABEL_URL && request.method === "DELETE")).toBe(true);
  });

  it("surfaces a 403 at once: only a 404 is a benign answer", async () => {
    const { client, requests } = stubGitHub(statusSequence([403]));

    await expect(client.removeLabel(REF, 42, "spec-failed")).rejects.toThrow(GitHubMessage[403]);

    expect(requests).toHaveLength(1);
  });
});
