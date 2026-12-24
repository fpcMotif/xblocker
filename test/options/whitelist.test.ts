import { Component } from "@effect/ui";
import { HtmlCommand } from "@effect/ui/html";
import { HtmlLocator, HtmlPlay } from "@effect/ui/html/testing";
import { Locator, Story, TestHost } from "@effect/ui/testing";
import { beforeEach, describe, expect, test } from "bun:test";
import { Effect, Layer, Option, Schema } from "effect";
import { TestClock } from "effect/testing";

import { renderOptions, unmountOptions } from "../../entrypoints/options/main.ts";
import {
  AddWhitelistHandle,
  DebounceWhitelistSearch,
  ExportWhitelistCommand,
  exportWhitelist,
  FileSchema,
  ImportWhitelistFile,
  importWhitelist,
  RemoveWhitelistHandle,
  WHITELIST_CONFIRM_WINDOW_MS,
  WHITELIST_IMPORT_MAX,
  WHITELIST_IMPORT_TOO_LARGE_MESSAGE,
  WHITELIST_SEARCH_DEBOUNCE_MS,
  WhitelistMessage,
  WhitelistPane,
  WhitelistPaneLayer,
} from "../../entrypoints/options/panes/whitelist.ts";
import { makeFakeStorageService, makeNoopHtmlHostLayer } from "../helpers/service-fakes.ts";
import { resetTestEnvironment, storageFake } from "../setup.ts";

function buildHandles(count: number): string[] {
  return Array.from({ length: count }, (_, i) => `user_${i}`);
}

describe("whitelist import/export helpers", () => {
  beforeEach(() => {
    resetTestEnvironment();
  });

  test("OW-01 importWhitelist accepts valid arrays, deduplicates, and rejects invalid payloads", async () => {
    expect(await importWhitelist("not json")).toEqual({ status: "invalid" });
    expect(await importWhitelist("{}")).toEqual({ status: "invalid" });
    expect(await importWhitelist('["alice", 42]')).toEqual({ status: "invalid" });
    expect(await importWhitelist('["@alice", "bad handle!"]')).toEqual({ status: "invalid" });

    const oversized = JSON.stringify(buildHandles(WHITELIST_IMPORT_MAX + 1));
    expect(await importWhitelist(oversized)).toEqual({ status: "tooLarge" });

    expect(await importWhitelist('["@Alice", "bob", "alice"]')).toEqual({
      status: "imported",
      added: 2,
      skippedDuplicates: 1,
    });
    expect(storageFake.data["whitelist"]).toEqual(["Alice", "bob"]);
  });

  test("OW-02 exportWhitelist invokes the download seam with a JSON Blob", async () => {
    let capturedName = "";
    let capturedBlob: Blob | undefined;
    exportWhitelist(["alice", "bob"], (filename, payload) => {
      capturedName = filename;
      capturedBlob = payload;
    });
    expect(capturedName).toBe("xblocker-whitelist.json");
    expect(capturedBlob).toBeInstanceOf(Blob);
    expect(await capturedBlob?.text()).toBe(JSON.stringify(["alice", "bob"], null, 2));
  });
});

describe("WhitelistPane Story", () => {
  test("OW-03 validates add results, debounces search, handles two-step confirm vs direct remove, export, and import", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const story = yield* Story.make(WhitelistPane, {
          initialEntries: ["alice", "bob"],
          confirmRequired: true,
        });

        story.send(WhitelistMessage.UpdatedAddDraft({ value: "  " }));
        story.send(WhitelistMessage.SubmittedAdd());
        story.expectExact(AddWhitelistHandle);
        story.resolve(
          AddWhitelistHandle,
          WhitelistMessage.CompletedAdd({ raw: "  ", result: "invalid" }),
        );
        expect(story.model.addError).toEqual(Option.some("Not a valid handle."));

        story.send(WhitelistMessage.UpdatedAddDraft({ value: "charlie" }));
        story.send(WhitelistMessage.SubmittedAdd());
        story.expectExact(AddWhitelistHandle);
        story.resolve(
          AddWhitelistHandle,
          WhitelistMessage.CompletedAdd({ raw: "charlie", result: "added" }),
        );
        story.resolve(HtmlCommand.Focus, { found: true });
        expect(story.model.entries).toEqual(["alice", "bob", "charlie"]);
        expect(story.model.addDraft).toBe("");
        expect(story.model.scrollTo).toBeDefined();

        story.send(WhitelistMessage.UpdatedAddDraft({ value: "alice" }));
        story.send(WhitelistMessage.SubmittedAdd());
        story.resolve(
          AddWhitelistHandle,
          WhitelistMessage.CompletedAdd({ raw: "alice", result: "exists" }),
        );
        expect(story.model.addError).toEqual(Option.some("That handle is already whitelisted."));

        story.send(WhitelistMessage.SubmittedAdd());
        story.resolve(
          AddWhitelistHandle,
          WhitelistMessage.CompletedAdd({ raw: "alice", result: "error" }),
        );
        expect(story.model.addError).toEqual(Option.some("Something went wrong. Try again."));

        story.send(WhitelistMessage.UpdatedSearchDraft({ value: " ali " }));
        expect(story.model.searchDraft).toBe(" ali ");
        story.expectExact(DebounceWhitelistSearch);
        story.resolve(DebounceWhitelistSearch, WhitelistMessage.AppliedSearch({ query: "ali" }));
        expect(story.model.searchQuery).toBe("ali");

        story.send(WhitelistMessage.SubmittedAdd());
        story.resolve(
          AddWhitelistHandle,
          WhitelistMessage.CompletedAdd({ raw: "diana", result: "added" }),
        );
        story.resolve(HtmlCommand.Focus, { found: true });
        expect(story.model.scrollTo).toBeUndefined();

        story.send(WhitelistMessage.ClickedRemove({ handle: "alice" }));
        expect(story.model.confirmingHandle).toEqual(Option.some("alice"));
        story.send(WhitelistMessage.ExpiredConfirm({ handle: "other" }));
        expect(story.model.confirmingHandle).toEqual(Option.some("alice"));
        story.send(WhitelistMessage.ExpiredConfirm({ handle: "alice" }));
        expect(Option.isNone(story.model.confirmingHandle)).toBe(true);

        story.send(WhitelistMessage.ClickedRemove({ handle: "alice" }));
        story.send(WhitelistMessage.ClickedRemove({ handle: "alice" }));
        story.expectExact(RemoveWhitelistHandle);
        story.keepPending(RemoveWhitelistHandle);
        story.send(WhitelistMessage.ClickedRemove({ handle: "alice" }));
        story.resolve(RemoveWhitelistHandle, WhitelistMessage.CompletedRemove({ handle: "alice" }));
        expect(story.model.entries).toEqual(["bob", "charlie", "diana"]);

        story.send(WhitelistMessage.ClickedExport());
        story.expectExact(ExportWhitelistCommand);
        story.resolve(ExportWhitelistCommand, Component.noop);

        story.send(WhitelistMessage.SelectedImportFile({ file: Option.none() }));
        const validFile = new File(['["dave"]'], "wl.json", { type: "application/json" });
        story.send(WhitelistMessage.SelectedImportFile({ file: Option.some(validFile) }));
        story.expectExact(ImportWhitelistFile);
        story.resolve(
          ImportWhitelistFile,
          WhitelistMessage.CompletedImport({
            status: { message: "Imported 1, skipped 0 duplicates.", tone: "default" },
            entries: Option.some(["dave", "bob", "charlie", "diana"]),
          }),
        );
        story.send(
          WhitelistMessage.CompletedImport({
            status: { message: "Bad", tone: "danger" },
            entries: Option.none(),
          }),
        );
        expect(story.model.entries).toEqual(["dave", "bob", "charlie", "diana"]);
      }).pipe(Effect.scoped, Effect.provide(TestHost.layer())),
    );
  });
});

describe("WhitelistPane HtmlPlay", () => {
  beforeEach(() => {
    resetTestEnvironment();
  });

  test("OW-04 renders 20,000 handles virtually, filters with debounce, adds, confirms remove, and exports", async () => {
    let forcedResult: "exists" | "error" | null = null;
    const fakeStorage = makeFakeStorageService({
      initialWhitelist: buildHandles(20_000),
      onAddToWhitelist: (username) => {
        if (forcedResult) return forcedResult;
        const normalized = username.trim().replace(/^@/, "");
        if (!/^[a-zA-Z0-9_]{1,15}$/.test(normalized)) return "invalid";
        fakeStorage.state.whitelist.push(normalized);
        return "added";
      },
    });
    const htmlHost = makeNoopHtmlHostLayer();
    const appLayer = Layer.provideMerge(
      WhitelistPaneLayer,
      Layer.mergeAll(fakeStorage.layer, htmlHost.layer, TestHost.layer()),
    ).pipe(Layer.provideMerge(TestClock.layer()));

    await Effect.runPromise(
      Effect.gen(function* () {
        const play = yield* HtmlPlay.make(WhitelistPane, {
          initialEntries: buildHandles(20_000),
          confirmRequired: true,
        });

        const mountedRows = play.root.all(Locator.attr("data-handle"));
        expect(mountedRows.length).toBeGreaterThan(0);
        expect(mountedRows.length).toBeLessThan(100);
        yield* play.expect(Locator.text("20000 handles")).toExist();

        const searchInput = HtmlLocator.role("searchbox", { name: "Search whitelist" });
        yield* play.type(searchInput, "user_9999");
        yield* TestClock.adjust(`${WHITELIST_SEARCH_DEBOUNCE_MS + 20} millis`);
        yield* play.expect(Locator.text("@user_9999")).toExist();
        yield* play.expect(Locator.text("1 of 20000 handles")).toExist();

        yield* play.type(searchInput, "nope");
        yield* TestClock.adjust(`${WHITELIST_SEARCH_DEBOUNCE_MS + 20} millis`);
        yield* play.expect(Locator.text('No handles match "nope".')).toExist();

        yield* play.type(searchInput, "");
        yield* TestClock.adjust(`${WHITELIST_SEARCH_DEBOUNCE_MS + 20} millis`);

        const addInput = HtmlLocator.role("textbox", { name: "Add handle to whitelist" });
        const addButton = HtmlLocator.role("button", { name: "Add" });
        yield* play.type(addInput, "bad handle");
        yield* play.click(addButton);
        yield* play.expect(addInput).toHaveAttribute("data-invalid", "true");
        yield* play.expect(Locator.text("Not a valid handle.")).toExist();

        forcedResult = "exists";
        yield* play.type(addInput, "user_0");
        yield* play.click(addButton);
        yield* play.expect(Locator.text("That handle is already whitelisted.")).toExist();

        forcedResult = "error";
        yield* play.click(addButton);
        yield* play.expect(Locator.text("Something went wrong. Try again.")).toExist();

        forcedResult = null;
        yield* play.type(addInput, "new_alice");
        yield* play.click(addButton);
        yield* play.expect(Locator.text("@new_alice")).toExist();
        yield* play.expect(Locator.text("20001 handles")).toExist();

        const removeBtn = HtmlLocator.role("button", { name: "Remove new_alice from whitelist" });
        yield* play.click(removeBtn);
        yield* play.expect(removeBtn).toHaveAttributes({ "data-confirming": "true" });
        yield* TestClock.adjust(`${WHITELIST_CONFIRM_WINDOW_MS + 20} millis`);
        yield* play.expect(removeBtn).toHaveAttributes({ "data-confirming": "false" });

        yield* play.click(removeBtn);
        yield* play.click(removeBtn);
        yield* play.expect(Locator.text("@new_alice")).toBeAbsent();

        yield* play.click(HtmlLocator.role("button", { name: "Export JSON" }));
        yield* play.click(HtmlLocator.role("button", { name: "Import JSON" }));
      }).pipe(Effect.scoped, Effect.provide(appLayer)),
    );
  });

  test("OW-05 instant removal when confirmRequired is false, singular count, and file import flows", async () => {
    const fakeStorage = makeFakeStorageService({
      initialWhitelist: ["alice"],
    });
    const htmlHost = makeNoopHtmlHostLayer();
    const appLayer = Layer.provideMerge(
      WhitelistPaneLayer,
      Layer.mergeAll(fakeStorage.layer, htmlHost.layer, TestHost.layer()),
    ).pipe(Layer.provideMerge(TestClock.layer()));

    await Effect.runPromise(
      Effect.gen(function* () {
        const play = yield* HtmlPlay.make(WhitelistPane, {
          initialEntries: ["alice"],
          confirmRequired: false,
        });

        yield* play.expect(Locator.text("1 handle")).toExist();
        yield* play.click(HtmlLocator.role("button", { name: "Remove alice from whitelist" }));
        yield* play.expect(Locator.text("No whitelisted handles yet.")).toExist();

        const badOutcome = yield* ImportWhitelistFile.make({
          file: new File(["{"], "bad.json", { type: "application/json" }),
        }).effect;
        expect(badOutcome).toEqual(
          WhitelistMessage.CompletedImport({
            status: { message: "That file isn't a whitelist export.", tone: "danger" },
            entries: Option.none(),
          }),
        );

        const bigOutcome = yield* ImportWhitelistFile.make({
          file: new File([JSON.stringify(buildHandles(WHITELIST_IMPORT_MAX + 1))], "big.json"),
        }).effect;
        expect(bigOutcome).toEqual(
          WhitelistMessage.CompletedImport({
            status: { message: WHITELIST_IMPORT_TOO_LARGE_MESSAGE, tone: "danger" },
            entries: Option.none(),
          }),
        );

        yield* play.change(Locator.attr("accept", "application/json"), {
          files: [new File(['["@eve"]'], "ok.json", { type: "application/json" })],
        });
        yield* play.expect(Locator.text("@eve")).toExist();
        yield* play.expect(Locator.text("Imported 1, skipped 0 duplicates.")).toExist();
      }).pipe(Effect.scoped, Effect.provide(appLayer)),
    );
  });

  test("OW-06 BrowserHost clicking Import JSON opens the hidden file input", async () => {
    expect(Schema.is(FileSchema)(new File([], "x.json"))).toBe(true);
    expect(Schema.is(FileSchema)("not-a-file")).toBe(false);
    window.location.hash = "#whitelist";
    await renderOptions(document.body);
    try {
      const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')!;
      let clicked = false;
      fileInput.click = () => {
        clicked = true;
      };
      const importBtn = Array.from(document.querySelectorAll("button")).find(
        (btn) => btn.textContent === "Import JSON",
      )!;
      importBtn.click();
      await Bun.sleep(20);
      expect(clicked).toBe(true);
    } finally {
      await unmountOptions(document.body);
    }
  });
});
