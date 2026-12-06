import type { RemoteAccount } from "../../packages/storage/blocked-store.ts";
import type { RemoteWhitelistEntry } from "../../packages/storage/whitelist-store.ts";
import { installRawFetch, urlOf } from "../helpers/content-hooks.ts";

export const CONVEX_ARRAY_LIMIT = 8192;
export const CLEAR_BATCH = 2000;

type Call = { url: string; path: string; args: Record<string, unknown> };

export type FakeConvex = {
  blocked: RemoteAccount[];
  whitelist: RemoteWhitelistEntry[];
  accepted: string[];
  calls: Call[];
  failRecordBatchAt: number | undefined;
  restore: () => void;
};

function ok(value: unknown): Response {
  return new Response(JSON.stringify({ status: "success", value, logLines: [] }), {
    status: 200,
  });
}

function fail(message: string): Response {
  return new Response(JSON.stringify({ status: "error", errorMessage: message, logLines: [] }), {
    status: 560,
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function returned(value: unknown[]): Response {
  if (value.length > CONVEX_ARRAY_LIMIT) {
    return fail(
      `Array length is too long (${value.length} > maximum length ${CONVEX_ARRAY_LIMIT})`,
    );
  }
  return ok(value);
}

function page(rows: readonly unknown[], args: Record<string, unknown>): Response {
  const opts = isRecord(args["paginationOpts"]) ? args["paginationOpts"] : {};
  const numItems = typeof opts["numItems"] === "number" ? opts["numItems"] : 0;
  const start = typeof opts["cursor"] === "string" ? Number(opts["cursor"]) : 0;
  const slice = rows.slice(start, start + numItems);
  if (slice.length > CONVEX_ARRAY_LIMIT) return returned(slice);
  const end = start + slice.length;
  return ok({ page: slice, isDone: end >= rows.length, continueCursor: String(end) });
}

export function blockedRows(count: number): RemoteAccount[] {
  return Array.from({ length: count }, (_, index) => ({
    xUserId: String(100_000 + index),
    handle: `user_${index}`,
    idUnknown: false,
    firstActionAt: 1,
    lastActionAt: 2,
    blockCount: 1,
    muteCount: 0,
    status: "active",
  }));
}

export function whitelistRows(count: number): RemoteWhitelistEntry[] {
  return Array.from({ length: count }, (_, index) => ({
    handle: `friend_${index}`,
    status: "active",
    updatedAt: index,
  }));
}

export function installFakeConvex(): FakeConvex {
  const server: FakeConvex = {
    blocked: [],
    whitelist: [],
    accepted: [],
    calls: [],
    failRecordBatchAt: undefined,
    restore: () => {},
  };
  let recordBatches = 0;
  const raw = installRawFetch(async (input, init) => {
    const url = urlOf(input);
    const body: unknown = JSON.parse(typeof init?.body === "string" ? init.body : "{}");
    const path = isRecord(body) && typeof body["path"] === "string" ? body["path"] : "";
    const sentArgs: unknown = isRecord(body) ? body["args"] : undefined;
    const args: Record<string, unknown> = isRecord(sentArgs) ? sentArgs : {};
    server.calls.push({ url, path, args });
    switch (path) {
      case "blocked:listBlocked":
        return returned(server.blocked);
      case "blocked:listBlockedPage":
        return page(server.blocked, args);
      case "whitelist:listWhitelist":
        return returned(server.whitelist);
      case "whitelist:listWhitelistPage":
        return page(server.whitelist, args);
      case "blocked:clearOwner":
        server.blocked = server.blocked.slice(CLEAR_BATCH);
        return ok(server.blocked.length === 0);
      case "blocked:recordActions": {
        const index = recordBatches;
        recordBatches += 1;
        if (index === server.failRecordBatchAt) return fail("Server overloaded");
        const actions = Array.isArray(args["actions"]) ? args["actions"] : [];
        for (const action of actions) {
          if (isRecord(action) && typeof action["clientActionId"] === "string") {
            server.accepted.push(action["clientActionId"]);
          }
        }
        return ok(null);
      }
      case "blocked:recordAction":
        if (typeof args["clientActionId"] === "string") {
          server.accepted.push(args["clientActionId"]);
        }
        return ok(null);
      case "whitelist:upsertWhitelistEntries":
        return ok(null);
      default:
        return fail(`Could not find public function for '${path}'`);
    }
  });
  server.restore = raw.restore;
  return server;
}

export function withConvexUrl(url: string | undefined): () => void {
  const original = process.env["VITE_CONVEX_URL"];
  if (url === undefined) delete process.env["VITE_CONVEX_URL"];
  else process.env["VITE_CONVEX_URL"] = url;
  return () => {
    if (original === undefined) delete process.env["VITE_CONVEX_URL"];
    else process.env["VITE_CONVEX_URL"] = original;
  };
}
