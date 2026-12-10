import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { blockedCollection, whitelistCollection } from "../sync-engine";
import type { RemoteAccount } from "../../storage/blocked-store";
import type { RemoteWhitelistEntry } from "../../storage/whitelist-store";

async function pullBlocked(): Promise<RemoteAccount[]> {
  return (await blockedCollection.loadAdapter()).pull();
}

async function pullWhitelist(): Promise<RemoteWhitelistEntry[]> {
  return (await whitelistCollection.loadAdapter()).pull();
}

async function clearCloud(): Promise<void> {
  const adapter = await blockedCollection.loadAdapter();
  if (!adapter.clear) throw new Error("blocked adapter missing clear()");
  await adapter.clear();
}

type SentRequest = { url: string; method: string; contentType: string | null; body: unknown };

const DEPLOYMENT = "https://demo-123.convex.cloud";
const originalFetch = globalThis.fetch;
let originalUrl: string | undefined;
let sent: SentRequest[] = [];
let replies: Response[] = [];

function reply(status: number, body: unknown): Response {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
}

function sentPath(request: SentRequest | undefined): unknown {
  const body = request?.body;
  return typeof body === "object" && body !== null && "path" in body ? body.path : undefined;
}

beforeEach(() => {
  sent = [];
  replies = [];
  originalUrl = process.env["VITE_CONVEX_URL"];
  process.env["VITE_CONVEX_URL"] = `${DEPLOYMENT}/`;
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : input.toString();
      const rawBody = typeof init?.body === "string" ? init.body : "null";
      const body: unknown = JSON.parse(rawBody);
      sent.push({
        url,
        method: init?.method ?? "GET",
        contentType: new Headers(init?.headers).get("Content-Type"),
        body,
      });
      const next = replies.shift();
      if (!next) throw new Error("unexpected request");
      return next;
    },
    { preconnect: originalFetch.preconnect },
  );
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalUrl === undefined) delete process.env["VITE_CONVEX_URL"];
  else process.env["VITE_CONVEX_URL"] = originalUrl;
});

describe("Convex HTTP transport", () => {
  test("CH-01 a query is a JSON POST to /api/query naming the function path", async () => {
    replies.push(
      reply(200, { status: "success", value: { page: [], isDone: true, continueCursor: "" } }),
    );
    await pullBlocked();
    expect(sent).toEqual([
      {
        url: `${DEPLOYMENT}/api/query`,
        method: "POST",
        contentType: "application/json",
        body: {
          path: "blocked:listBlockedPage",
          args: { paginationOpts: { numItems: 1000, cursor: null } },
          format: "json",
        },
      },
    ]);
  });

  test("CH-02 the pull follows continueCursor until isDone and returns every page's rows", async () => {
    const account = (xUserId: string, handle: string): RemoteAccount => ({
      xUserId,
      handle,
      idUnknown: false,
      firstActionAt: 1,
      lastActionAt: 2,
      blockCount: 1,
      muteCount: 0,
      status: "active",
    });
    const first = account("1", "a");
    const second = account("2", "b");
    replies.push(
      reply(200, {
        status: "success",
        value: { page: [first], isDone: false, continueCursor: "c1" },
      }),
      reply(200, {
        status: "success",
        value: { page: [second], isDone: true, continueCursor: "c2" },
      }),
    );
    expect(await pullBlocked()).toEqual([first, second]);
    expect(sent.map((request) => request.body)).toEqual([
      expect.objectContaining({ args: { paginationOpts: { numItems: 1000, cursor: null } } }),
      expect.objectContaining({ args: { paginationOpts: { numItems: 1000, cursor: "c1" } } }),
    ]);
  });

  test("CH-03 a function error reply (HTTP 560) rejects with the server's message", async () => {
    replies.push(reply(560, { status: "error", errorMessage: "Server Error: boom" }));
    await expect(pullBlocked()).rejects.toThrow(/^Server Error: boom$/);
  });

  test("CH-04 a deployment without the paged whitelist query falls back to the unpaged one", async () => {
    const entry: RemoteWhitelistEntry = { handle: "kept", status: "active", updatedAt: 5 };
    replies.push(
      reply(560, {
        status: "error",
        errorMessage: "Could not find public function for 'whitelist:listWhitelistPage'",
      }),
      reply(200, { status: "success", value: [entry] }),
    );
    expect(await pullWhitelist()).toEqual([entry]);
    expect(sent[1]?.body).toEqual({ path: "whitelist:listWhitelist", args: {}, format: "json" });
  });

  test("CH-05 a non-function HTTP failure rejects with the response text", async () => {
    replies.push(reply(503, "upstream unavailable"));
    await expect(pullBlocked()).rejects.toThrow("upstream unavailable");
  });

  test("CH-06 a reply without a status envelope is rejected", async () => {
    replies.push(reply(200, { value: [] }));
    await expect(pullBlocked()).rejects.toThrow("Unexpected Convex reply");
  });

  test("CH-07 clearCloud repeats the clearOwner mutation until the server reports done", async () => {
    replies.push(
      reply(200, { status: "success", value: false }),
      reply(200, { status: "success", value: true }),
    );
    await clearCloud();
    expect(sent.map((request) => [request.url, sentPath(request)])).toEqual([
      [`${DEPLOYMENT}/api/mutation`, "blocked:clearOwner"],
      [`${DEPLOYMENT}/api/mutation`, "blocked:clearOwner"],
    ]);
  });
});
