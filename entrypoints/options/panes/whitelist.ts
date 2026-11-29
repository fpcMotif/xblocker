// Whitelist pane: backed by packages/storage/whitelist-store only (no other storage). The store keeps
// just an ordered list of handles, no per-entry "added at" timestamp — so the table shows
// Handle + Remove only rather than fabricating a date the store never recorded.

import * as stylex from "@stylexjs/stylex";
import { createIcon } from "../../lib/icons";
import { optionsShellStyles as shellStyles } from "../options-shell.stylex";
import { optionsTableStyles as styles } from "../options-table.stylex";
import { normalizeSettings, normalizeUsername } from "../../../packages/storage/settings";
import {
  addManyToWhitelist,
  addToWhitelist,
  getWhitelist,
  removeFromWhitelist,
  type WhitelistAddResult,
} from "../../../packages/storage/whitelist-store";
import { storageGet, SETTINGS_KEY } from "../../../packages/storage/chrome-storage";
import { downloadJson, type DownloadFn } from "../download";
import { createVirtualList, type VirtualList } from "../virtual-list";

export const WHITELIST_ROW_HEIGHT = 40;
export const WHITELIST_SEARCH_DEBOUNCE_MS = 120;
export const WHITELIST_CONFIRM_WINDOW_MS = 3000;

/** Above this many handles a file is rejected outright rather than run through the
 *  batched mutation — keeps a single import from blocking the mutation queue for an
 *  unbounded amount of time. */
export const WHITELIST_IMPORT_MAX = 10_000;
export const WHITELIST_IMPORT_TOO_LARGE_MESSAGE = "Import too large (max 10,000 handles).";

export type WhitelistImportOutcome =
  | { status: "invalid" }
  | { status: "tooLarge" }
  | { status: "imported"; added: number; skippedDuplicates: number };

/** Shape-validate then persist a whitelist export file's contents through
 *  addManyToWhitelist's single-read/single-write batch path — no per-item
 *  read-modify-write, so a large file doesn't cost O(n^2). Rejects (as "invalid")
 *  unless every element is a string that normalizeUsername accepts; that check runs to
 *  completion before anything is written, so a bad file never partially imports. Rejects
 *  (as "tooLarge") a file with more than WHITELIST_IMPORT_MAX handles, before spending
 *  any time validating or writing it. */
export async function importWhitelist(raw: string): Promise<WhitelistImportOutcome> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { status: "invalid" };
  }
  if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === "string")) {
    return { status: "invalid" };
  }
  if (parsed.length > WHITELIST_IMPORT_MAX) {
    return { status: "tooLarge" };
  }
  const usernames = parsed.map((item) => normalizeUsername(item));
  const validUsernames = usernames.filter((username): username is string => username !== null);
  if (validUsernames.length !== usernames.length) {
    return { status: "invalid" };
  }

  const { added, skipped } = await addManyToWhitelist(validUsernames);
  return { status: "imported", added, skippedDuplicates: skipped };
}

/** Small seam so tests can stub Blob/URL/anchor-click behavior. */
export function exportWhitelist(list: string[], download?: DownloadFn): void {
  downloadJson("xblocker-whitelist.json", list, download);
}

const ROW_GRID = "minmax(0, 1fr) auto";

type PaneHandle = { destroy(): void };

export type WhitelistPaneOptions = {
  getViewportHeight?: () => number;
};

export async function renderWhitelistPane(
  container: HTMLElement,
  opts: WhitelistPaneOptions = {},
): Promise<PaneHandle> {
  const [whitelist, storedSettings] = await Promise.all([
    getWhitelist(),
    storageGet<unknown>(SETTINGS_KEY),
  ]);
  const confirmRequired = normalizeSettings(storedSettings).confirmDestructiveActions;
  let entries = whitelist;
  let entriesLower = whitelist.map((entry) => entry.toLowerCase());
  let searchQuery = "";
  let searchDebounce: ReturnType<typeof setTimeout> | undefined;
  let confirmingHandle: string | undefined;
  let confirmTimer: ReturnType<typeof setTimeout> | undefined;
  const removingHandles = new Set<string>();
  let tableScroll: HTMLElement | undefined;
  let virtualList: VirtualList<string> | undefined;
  let onTableClick: ((event: MouseEvent) => void) | undefined;

  const wrapper = document.createElement("div");
  wrapper.className = `${stylex.props(styles.paneTable).className} xb-opt-pane-table`;

  const header = document.createElement("div");
  header.className = `${stylex.props(shellStyles.paneHeader).className} xb-opt-pane-header`;
  const h1 = document.createElement("h1");
  h1.className = `${stylex.props(shellStyles.paneHeaderH1).className}`;
  h1.textContent = "Whitelist";
  const desc = document.createElement("p");
  desc.className = `${stylex.props(shellStyles.paneHeaderP).className}`;
  desc.textContent = "Handles excluded from bulk block and mute runs.";
  header.append(h1, desc);

  const toolbar = document.createElement("div");
  toolbar.className = `${stylex.props(styles.toolbar).className} xb-opt-toolbar`;

  const addForm = document.createElement("form");
  addForm.style.display = "flex";
  addForm.style.gap = "8px";

  const addInput = document.createElement("input");
  addInput.className = `${stylex.props(styles.input).className} xb-opt-input`;
  addInput.placeholder = "@handle";
  addInput.autocomplete = "off";
  addInput.setAttribute("aria-label", "Add handle to whitelist");

  const addButton = document.createElement("button");
  addButton.type = "submit";
  addButton.className = `${stylex.props(styles.btn, styles.btnPrimary).className} xb-opt-btn`;
  addButton.dataset.variant = "primary";
  addButton.textContent = "Add";

  addForm.append(addInput, addButton);

  const addCaption = document.createElement("p");
  addCaption.className = `${stylex.props(styles.fieldCaption).className} xb-opt-field-caption`;
  addCaption.hidden = true;

  const searchInput = document.createElement("input");
  searchInput.className = `${stylex.props(styles.input).className} xb-opt-input`;
  searchInput.type = "search";
  searchInput.placeholder = "Search whitelist";
  searchInput.setAttribute("aria-label", "Search whitelist");

  const spacer = document.createElement("div");
  spacer.className = `${stylex.props(styles.toolbarSpacer).className} xb-opt-toolbar-spacer`;

  const importButton = document.createElement("button");
  importButton.type = "button";
  importButton.className = `${stylex.props(styles.btn, styles.btnSecondary).className} xb-opt-btn`;
  importButton.dataset.variant = "secondary";
  importButton.textContent = "Import JSON";

  const exportButton = document.createElement("button");
  exportButton.type = "button";
  exportButton.className = `${stylex.props(styles.btn, styles.btnSecondary).className} xb-opt-btn`;
  exportButton.dataset.variant = "secondary";
  exportButton.textContent = "Export JSON";

  const fileInput = document.createElement("input");
  fileInput.type = "file";
  fileInput.accept = "application/json";
  fileInput.hidden = true;

  toolbar.append(addForm, searchInput, spacer, importButton, exportButton, fileInput);

  const importResult = document.createElement("p");
  importResult.className = `${stylex.props(styles.fieldCaption).className} xb-opt-field-caption`;
  importResult.hidden = true;

  const tableArea = document.createElement("div");

  const footer = document.createElement("div");
  footer.className = `${stylex.props(styles.footer).className} xb-opt-footer`;
  const footerCount = document.createElement("span");
  footerCount.className = "xb-opt-footer-count";
  footer.appendChild(footerCount);

  wrapper.append(header, toolbar, addCaption, importResult, tableArea, footer);
  container.replaceChildren(wrapper);

  function clearConfirm(): void {
    if (confirmTimer !== undefined) {
      clearTimeout(confirmTimer);
      confirmTimer = undefined;
    }
    confirmingHandle = undefined;
  }

  function teardownTable(): void {
    if (tableScroll && onTableClick) {
      tableScroll.removeEventListener("click", onTableClick);
    }
    onTableClick = undefined;
    tableScroll = undefined;
    virtualList?.destroy();
    virtualList = undefined;
  }

  function visibleEntries(): string[] {
    if (!searchQuery) return entries;
    const needle = searchQuery.toLowerCase();
    const matched: string[] = [];
    for (const [index, entry] of entries.entries()) {
      if (entriesLower[index]?.includes(needle)) {
        matched.push(entry);
      }
    }
    return matched;
  }

  function renderRow(handle: string): HTMLElement {
    const row = document.createElement("div");
    row.className = `${stylex.props(styles.tableRow).className} xb-opt-table-row`;
    row.style.gridTemplateColumns = ROW_GRID;
    row.tabIndex = 0;

    const handleCell = document.createElement("span");
    handleCell.className = `${stylex.props(styles.cellHandle).className} xb-opt-cell-handle`;
    handleCell.textContent = `@${handle}`;

    const button = document.createElement("button");
    button.className = `${stylex.props(styles.ghostIcon).className} xb-opt-ghost-icon`;
    button.setAttribute("aria-label", `Remove ${handle} from whitelist`);
    button.dataset.handle = handle;
    if (confirmingHandle === handle) {
      button.dataset.confirming = "true";
      button.textContent = "Confirm?";
    } else {
      button.dataset.confirming = "false";
      button.appendChild(createIcon("cross", 14));
    }

    row.append(handleCell, button);
    return row;
  }

  function createTableHeader(): HTMLElement {
    const head = document.createElement("div");
    head.className = `${stylex.props(styles.tableHead).className} xb-opt-table-head`;
    head.style.gridTemplateColumns = ROW_GRID;
    const handleHead = document.createElement("span");
    handleHead.textContent = "Handle";
    head.append(handleHead, document.createElement("span"));
    return head;
  }

  async function commitRemove(handle: string): Promise<void> {
    removingHandles.add(handle);
    try {
      await removeFromWhitelist(handle);
      const index = entriesLower.indexOf(handle.toLowerCase());
      if (index !== -1) {
        entries.splice(index, 1);
        entriesLower.splice(index, 1);
      }
      refresh();
    } finally {
      removingHandles.delete(handle);
    }
  }

  function buildTable(): void {
    const table = document.createElement("div");
    table.className = `${stylex.props(styles.table).className} xb-opt-table`;
    const head = createTableHeader();

    const scroll = document.createElement("div");
    scroll.className = `${stylex.props(styles.tableScroll).className} xb-opt-table-scroll`;
    table.append(head, scroll);
    tableArea.replaceChildren(table);
    tableScroll = scroll;

    virtualList = createVirtualList<string>({
      container: scroll,
      rowHeight: WHITELIST_ROW_HEIGHT,
      renderRow,
      ...(opts.getViewportHeight ? { getViewportHeight: opts.getViewportHeight } : undefined),
    });

    onTableClick = (event: MouseEvent) => {
      if (!(event.target instanceof Element)) return;
      const button = event.target.closest<HTMLButtonElement>("button[data-handle]");
      if (!button) return;
      const handle = button.dataset.handle;
      if (!handle || removingHandles.has(handle)) return;

      if (!confirmRequired || confirmingHandle === handle) {
        clearConfirm();
        void commitRemove(handle);
        return;
      }

      clearConfirm();
      const prevButton = scroll.querySelector<HTMLButtonElement>('button[data-confirming="true"]');
      if (prevButton && prevButton !== button) {
        prevButton.dataset.confirming = "false";
        prevButton.replaceChildren(createIcon("cross", 14));
      }
      confirmingHandle = handle;
      button.dataset.confirming = "true";
      button.textContent = "Confirm?";
      confirmTimer = setTimeout(() => {
        clearConfirm();
        virtualList?.render();
      }, WHITELIST_CONFIRM_WINDOW_MS);
    };
    scroll.addEventListener("click", onTableClick);
  }

  function refresh(): void {
    const visible = visibleEntries();

    footer.style.display = entries.length === 0 ? "none" : "";
    const noun = entries.length === 1 ? "handle" : "handles";
    footerCount.textContent =
      visible.length === entries.length
        ? `${entries.length} ${noun}`
        : `${visible.length} of ${entries.length} ${noun}`;

    if (entries.length === 0) {
      teardownTable();
      const empty = document.createElement("div");
      empty.className = `${stylex.props(shellStyles.empty).className} xb-opt-empty`;
      const title = document.createElement("p");
      title.textContent = "No whitelisted handles yet.";
      const hint = document.createElement("p");
      hint.textContent = "Add a handle above to exclude it from bulk block and mute runs.";
      empty.append(title, hint);
      tableArea.replaceChildren(empty);
      return;
    }

    if (visible.length === 0) {
      teardownTable();
      const table = document.createElement("div");
      table.className = `${stylex.props(styles.table).className} xb-opt-table`;
      const noMatches = document.createElement("p");
      noMatches.className = `${stylex.props(styles.fieldCaption).className} xb-opt-field-caption`;
      noMatches.style.padding = "16px";
      noMatches.textContent = `No handles match "${searchQuery}".`;
      table.append(createTableHeader(), noMatches);
      tableArea.replaceChildren(table);
      return;
    }

    if (!tableScroll || !virtualList) {
      buildTable();
    }
    virtualList?.setItems(visible);
  }

  const submitAdd = async (event: SubmitEvent): Promise<void> => {
    event.preventDefault();
    const raw = addInput.value;
    const result: WhitelistAddResult = await addToWhitelist(raw);
    if (result === "added") {
      const username = normalizeUsername(raw);
      if (username) {
        entries.push(username);
        entriesLower.push(username.toLowerCase());
      }
      addInput.value = "";
      addInput.removeAttribute("data-invalid");
      addCaption.hidden = true;
      refresh();
      addInput.focus();
      if (!searchQuery && tableScroll && virtualList) {
        tableScroll.scrollTop = entries.length * WHITELIST_ROW_HEIGHT;
        virtualList.render();
      }
      return;
    }
    addInput.dataset.invalid = "true";
    addCaption.hidden = false;
    addCaption.dataset.tone = "danger";
    addCaption.textContent =
      result === "invalid"
        ? "Not a valid handle."
        : result === "exists"
          ? "That handle is already whitelisted."
          : "Something went wrong. Try again.";
  };
  addForm.addEventListener("submit", (event) => {
    void submitAdd(event);
  });

  searchInput.addEventListener("input", () => {
    if (searchDebounce !== undefined) clearTimeout(searchDebounce);
    searchDebounce = setTimeout(() => {
      searchQuery = searchInput.value.trim();
      refresh();
    }, WHITELIST_SEARCH_DEBOUNCE_MS);
  });

  exportButton.addEventListener("click", () => {
    exportWhitelist(entries);
  });

  importButton.addEventListener("click", () => {
    fileInput.value = "";
    fileInput.click();
  });

  const importFile = async (): Promise<void> => {
    const file = fileInput.files?.[0];
    if (!file) return;
    const raw = await file.text();
    const outcome = await importWhitelist(raw);
    importResult.hidden = false;
    if (outcome.status === "invalid") {
      importResult.dataset.tone = "danger";
      importResult.textContent = "That file isn't a whitelist export.";
      return;
    }
    if (outcome.status === "tooLarge") {
      importResult.dataset.tone = "danger";
      importResult.textContent = WHITELIST_IMPORT_TOO_LARGE_MESSAGE;
      return;
    }
    importResult.removeAttribute("data-tone");
    importResult.textContent = `Imported ${outcome.added}, skipped ${outcome.skippedDuplicates} duplicates.`;
    entries = await getWhitelist();
    entriesLower = entries.map((entry) => entry.toLowerCase());
    refresh();
  };
  fileInput.addEventListener("change", () => {
    void importFile();
  });

  refresh();

  return {
    destroy() {
      if (searchDebounce !== undefined) clearTimeout(searchDebounce);
      clearConfirm();
      teardownTable();
    },
  };
}
