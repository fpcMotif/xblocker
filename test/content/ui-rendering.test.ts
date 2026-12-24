// Catalog: TH-* (detectTheme / applyTheme), ST-* (ensureStyles), IC-* (createIcon),
// BT-* (createActionButton / setButtonIcon), TO-* (showToast), MD-* (showWhitelistModal).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Component } from "@effect/ui";
import { Locator, Story, TestHost } from "@effect/ui/testing";
import { HtmlPlay } from "@effect/ui/html/testing";
import { Effect, Layer, Option, Stream } from "effect";
import { TestClock } from "effect/testing";

import { createActionButton } from "../../entrypoints/content/buttons.ts";
import { createIcon } from "../../entrypoints/content/icons.ts";
import {
  DismissToast,
  FocusInvalidUsername,
  MODAL_EXIT_MS,
  OverlayDomService,
  OverlayToastService,
  RestoreOverlayFocus,
  ScheduleModalDismissed,
  showToast,
  showWhitelistModal,
  SubmitWhitelistHandle,
  ToastBusService,
  ToastHost,
  ToastHostMessage,
  unmountOverlays,
  WaitModalExit,
  WhitelistDialog,
  WhitelistDialogLayer,
  WhitelistDialogMessage,
  WhitelistDialogPhase,
} from "../../entrypoints/content/overlays.ts";
import { ensureStyles } from "../../entrypoints/content/styles.ts";
import { applyTheme, detectTheme, observeThemeChanges } from "../../entrypoints/content/theme.ts";
import { makeFakeStorageService, makeNoopHtmlHostLayer } from "../helpers/service-fakes.ts";
import {
  flushScheduler,
  installManualTimers,
  settleMicrotasks,
  type ManualTimers,
} from "../helpers/timers.ts";
import { resetTestEnvironment, storageFake } from "../setup.ts";

// happy-dom implements requestAnimationFrame with a captured native
// setImmediate, so manual setTimeout fakes never intercept it. Awaiting a
// chained frame guarantees every previously queued rAF callback has run.
function nextAnimationFrame(): Promise<void> {
  return new Promise((resolve) => {
    requestAnimationFrame(() => {
      resolve();
    });
  });
}

function getToast(message: string): HTMLElement {
  const toast = Array.from(document.querySelectorAll<HTMLElement>(".xb-toast")).find(
    (node) => node.textContent?.includes(message) ?? false,
  );
  if (!toast) {
    throw new Error(`Unable to find a toast containing "${message}"`);
  }
  return toast;
}

function getModal(): HTMLElement {
  const modal = document.getElementById("xblocker-modal");
  if (!modal) {
    throw new Error("Whitelist modal is not in the document");
  }
  return modal;
}

function click(target: EventTarget): void {
  target.dispatchEvent(new MouseEvent("click", { bubbles: true }));
}

describe("detectTheme", () => {
  beforeEach(() => {
    resetTestEnvironment();
  });

  test("TH-01 defaults to light when no dark signal is present", () => {
    expect(detectTheme()).toBe("light");
  });

  test("TH-02 detects dark mode from html color-scheme", () => {
    document.documentElement.style.colorScheme = "dark";
    expect(detectTheme()).toBe("dark");
  });

  test("TH-03 detects dark mode from an inline black body background", () => {
    document.body.style.backgroundColor = "rgb(0, 0, 0)";
    expect(detectTheme()).toBe("dark");
  });

  test("TH-04 detects dark mode from a stylesheet-computed black body background", () => {
    document.body.style.backgroundColor = "";
    const sheet = document.createElement("style");
    sheet.textContent = "body { background-color: rgb(0, 0, 0); }";
    document.head.appendChild(sheet);
    expect(detectTheme()).toBe("dark");
  });

  test("TH-05 detects dark from [data-theme=dark] when the surface is indeterminate", () => {
    // Weak hints only apply once the surface can't settle the theme itself, so
    // clear the body background to make it indeterminate (see TH-05b / TD-05 for
    // the light-surface case where the hint is correctly ignored).
    document.body.style.backgroundColor = "";
    const node = document.createElement("div");
    node.setAttribute("data-theme", "dark");
    document.body.appendChild(node);
    expect(detectTheme()).toBe("dark");
  });

  test("TH-05b a [data-theme=dark] element does NOT flip a clearly light surface", () => {
    const node = document.createElement("div");
    node.setAttribute("data-theme", "dark");
    document.body.appendChild(node);
    expect(detectTheme()).toBe("light");
  });

  test("TH-06 detects dark from a black theme-color meta when the surface is indeterminate", () => {
    document.body.style.backgroundColor = "";
    const meta = document.createElement("meta");
    meta.setAttribute("name", "theme-color");
    meta.setAttribute("content", "#000000");
    document.head.appendChild(meta);
    expect(detectTheme()).toBe("dark");
  });

  test("TH-07 a non-black theme-color meta tag stays light", () => {
    const meta = document.createElement("meta");
    meta.setAttribute("name", "theme-color");
    meta.setAttribute("content", "#ffffff");
    document.head.appendChild(meta);
    expect(detectTheme()).toBe("light");
  });
});

describe("applyTheme", () => {
  beforeEach(() => {
    resetTestEnvironment();
  });

  test("TH-08 stamps data-xb-theme on every .xb-root node and nothing else", () => {
    const dock = document.createElement("div");
    dock.className = "xb-root xb-rail";
    const toastNode = document.createElement("div");
    toastNode.className = "xb-root xb-toast";
    const plain = document.createElement("div");
    document.body.append(dock, toastNode, plain);

    applyTheme();

    expect(dock.dataset.xbTheme).toBe("light");
    expect(toastNode.dataset.xbTheme).toBe("light");
    expect(plain.dataset.xbTheme).toBeUndefined();
  });

  test("TH-09 re-stamps roots when the page flips to dark", () => {
    const root = document.createElement("div");
    root.className = "xb-root";
    document.body.appendChild(root);

    applyTheme();
    expect(root.dataset.xbTheme).toBe("light");

    document.documentElement.style.colorScheme = "dark";
    applyTheme();
    expect(root.dataset.xbTheme).toBe("dark");
  });

  test("TH-10 observeThemeChanges re-stamps roots when a watched attribute mutates", async () => {
    const root = document.createElement("div");
    root.className = "xb-root";
    document.body.appendChild(root);
    // Indeterminate surface so the watched data-theme mutation is what decides.
    document.body.style.backgroundColor = "";
    applyTheme();
    expect(root.dataset.xbTheme).toBe("light");

    const observer = observeThemeChanges();
    document.documentElement.setAttribute("data-theme", "dark");
    await nextAnimationFrame();

    expect(root.dataset.xbTheme).toBe("dark");
    observer.disconnect();
  });
});

describe("ensureStyles", () => {
  beforeEach(() => {
    resetTestEnvironment();
  });

  test("ST-01 injects style#xblocker-styles into head with OKLCH tokens", () => {
    ensureStyles();
    const style = document.getElementById("xblocker-styles");
    expect(style).toBeTruthy();
    expect(style?.tagName).toBe("STYLE");
    expect(style?.parentElement).toBe(document.head);
    expect(style?.textContent).toContain("oklch(");
    expect(style?.textContent).toContain(".xb-root");
    expect(style?.textContent).toContain("--xb-primary");
  });

  test("ST-02 repeated calls keep a single style node", () => {
    ensureStyles();
    ensureStyles();
    ensureStyles();
    expect(document.querySelectorAll("style#xblocker-styles")).toHaveLength(1);
  });

  test("ST-03 re-running restores tampered content on the same node", () => {
    ensureStyles();
    const style = document.getElementById("xblocker-styles");
    expect(style).toBeTruthy();
    if (!style) {
      return;
    }
    style.textContent = "/* tampered */";

    ensureStyles();

    expect(document.getElementById("xblocker-styles")).toBe(style);
    expect(style.textContent).toContain("oklch(");
    expect(style.textContent).not.toContain("tampered");
  });
});

describe("createIcon", () => {
  beforeEach(() => {
    resetTestEnvironment();
  });

  test("IC-01 builds an 18px currentColor-stroked SVG for each glyph type", () => {
    for (const type of ["block", "mute", "whitelist", "settings", "check", "cross"] as const) {
      const svg = createIcon(type);
      expect(svg.tagName.toLowerCase()).toBe("svg");
      expect(svg.getAttribute("width")).toBe("18");
      expect(svg.getAttribute("height")).toBe("18");
      expect(svg.getAttribute("viewBox")).toBe("0 0 24 24");
      expect(svg.getAttribute("aria-hidden")).toBe("true");
      expect(svg.innerHTML).toContain('stroke="currentColor"');
      expect(svg.classList.contains("xb-spin")).toBe(false);
    }
  });

  test("IC-02 applies an explicit size to width and height", () => {
    const svg = createIcon("mute", 24);
    expect(svg.getAttribute("width")).toBe("24");
    expect(svg.getAttribute("height")).toBe("24");
  });

  test("IC-03 the loading icon spins via the xb-spin class", () => {
    const svg = createIcon("loading");
    expect(svg.classList.contains("xb-spin")).toBe(true);
    expect(svg.querySelectorAll("circle")).toHaveLength(1);
    expect(svg.innerHTML).toContain("stroke-dasharray");
    expect(svg.getAttribute("width")).toBe("18");
  });

  test("IC-04 the drag icon is six distinct currentColor dots", () => {
    const svg = createIcon("drag", 14);
    expect(svg.getAttribute("width")).toBe("14");
    const circles = Array.from(svg.querySelectorAll("circle"));
    expect(circles).toHaveLength(6);
    for (const circle of circles) {
      expect(circle.getAttribute("fill")).toBe("currentColor");
    }
    const centers = circles.map(
      (circle) => `${circle.getAttribute("cx")},${circle.getAttribute("cy")}`,
    );
    expect(new Set(centers).size).toBe(6);
  });
});

describe("createActionButton", () => {
  let timers: ManualTimers | null = null;

  beforeEach(() => {
    resetTestEnvironment();
    timers = installManualTimers();
  });

  afterEach(() => {
    timers?.uninstall();
    timers = null;
  });

  test("BT-01 renders an idle xb-btn with label, title, and stacked icon slots", () => {
    const button = createActionButton({
      action: "settings",
      icon: "settings",
      label: "Open settings",
      onClick: () => {},
    });

    expect(button.className).toBe("xb-btn");
    expect(button.getAttribute("type")).toBe("button");
    expect(button.dataset.action).toBe("settings");
    expect(button.dataset.state).toBe("idle");
    expect(button.getAttribute("aria-label")).toBe("Open settings");
    expect(button.getAttribute("title")).toBe("Open settings");
    expect(button.querySelector(".xb-icon-main svg")).toBeTruthy();
    expect(button.querySelector(".xb-icon-status")?.children).toHaveLength(0);
  });

  test("BT-02 click runs busy -> success -> idle with aria-busy and status icons", async () => {
    const gate: { release?: () => void } = {};
    const button = createActionButton({
      action: "block",
      icon: "block",
      label: "Block @target",
      onClick: () =>
        new Promise<void>((resolve) => {
          gate.release = resolve;
        }),
    });
    document.body.appendChild(button);

    click(button);
    expect(button.dataset.state).toBe("busy");
    expect(button.getAttribute("aria-busy")).toBe("true");
    expect(button.querySelector(".xb-icon-status svg")?.classList.contains("xb-spin")).toBe(true);

    gate.release?.();
    await settleMicrotasks();

    expect(button.dataset.state).toBe("success");
    expect(button.hasAttribute("aria-busy")).toBe(false);
    // Check-mark path replaces the spinner in the status slot.
    expect(button.querySelector(".xb-icon-status svg")?.innerHTML).toContain("M5 12.5");
    expect(timers?.pendingDelays()).toEqual([1400]);

    timers?.flush();
    expect(button.dataset.state).toBe("idle");
  });

  test("BT-03 a throwing onClick lands in error state, then resets to idle", async () => {
    const button = createActionButton({
      action: "mute",
      icon: "mute",
      label: "Mute @target",
      onClick: () => Promise.reject(new Error("boom")),
    });
    document.body.appendChild(button);

    click(button);
    await settleMicrotasks();

    expect(button.dataset.state).toBe("error");
    expect(button.hasAttribute("aria-busy")).toBe(false);
    // Cross path in the status slot.
    expect(button.querySelector(".xb-icon-status svg")?.innerHTML).toContain("M7 7l10 10");

    timers?.flush();
    expect(button.dataset.state).toBe("idle");
  });

  test("BT-04 re-clicks are ignored until the state resets to idle", async () => {
    const gate: { release?: () => void } = {};
    let calls = 0;
    const button = createActionButton({
      action: "whitelist",
      icon: "whitelist",
      label: "Whitelist @target",
      onClick: () => {
        calls++;
        return new Promise<void>((resolve) => {
          gate.release = resolve;
        });
      },
    });
    document.body.appendChild(button);

    click(button);
    expect(calls).toBe(1);
    click(button);
    expect(calls).toBe(1); // busy: ignored

    gate.release?.();
    await settleMicrotasks();
    expect(button.dataset.state).toBe("success");
    click(button);
    expect(calls).toBe(1); // success (reset timer pending): still ignored

    timers?.flush();
    expect(button.dataset.state).toBe("idle");
    click(button);
    expect(calls).toBe(2); // idle again: accepted
  });

  test("BT-05 onClick receives the button element itself", async () => {
    const seen: { button?: HTMLButtonElement } = {};
    const button = createActionButton({
      action: "whitelist",
      icon: "whitelist",
      label: "Whitelist @target",
      onClick: (self) => {
        seen.button = self;
      },
    });
    document.body.appendChild(button);

    click(button);
    await settleMicrotasks();

    expect(seen.button).toBe(button);
  });
});

describe("showToast", () => {
  let timers: ManualTimers | null = null;

  beforeEach(() => {
    resetTestEnvironment();
    timers = installManualTimers();
  });

  afterEach(async () => {
    timers?.uninstall();
    timers = null;
    await unmountOverlays();
  });

  test("TO-01 appends a status toast carrying the message, dot, and type", async () => {
    showToast("Blocked @user", "success");
    await flushScheduler();
    const toast = getToast("Blocked @user");
    expect(toast.classList.contains("xb-root")).toBe(true);
    expect(toast.dataset.type).toBe("success");
    expect(toast.getAttribute("role")).toBe("dialog");
    expect(toast.querySelector(".xb-toast-dot")).toBeTruthy();
  });

  test("TO-02 defaults to the info type when none is given", async () => {
    showToast("Default type");
    await flushScheduler();
    expect(getToast("Default type").dataset.type).toBe("info");
  });

  test("TO-03 opens on the next animation frame", async () => {
    showToast("Opening soon");
    await nextAnimationFrame();
    await flushScheduler();
    const toast = getToast("Opening soon");
    expect(toast.dataset.state).toBe("open");
  });

  test("TO-04 auto-dismisses through the 3000ms close timeout and transition", async () => {
    showToast("Temporary notice");
    await flushScheduler();
    const toast = getToast("Temporary notice");
    expect(timers?.pendingDelays()).toEqual([3000]);

    timers?.flushUpTo(3000);
    await flushScheduler();
    expect(toast.dataset.state).toBe("closed");
    expect(document.body.contains(toast)).toBe(true);

    await nextAnimationFrame();
    await flushScheduler();
    expect(document.body.contains(toast)).toBe(false);
  });

  test("TO-05 click dismisses an open toast", async () => {
    showToast("Click to dismiss", "warning");
    await flushScheduler();
    const toast = getToast("Click to dismiss");
    await nextAnimationFrame();
    await flushScheduler();
    expect(toast.dataset.state).toBe("open");

    click(toast);
    await flushScheduler();
    expect(toast.dataset.state).toBe("closed");

    await nextAnimationFrame();
    await flushScheduler();
    expect(document.body.contains(toast)).toBe(false);
  });

  test("TO-06 stamps the detected theme on the toast root", async () => {
    document.documentElement.style.colorScheme = "dark";
    showToast("Dark themed");
    await flushScheduler();
    expect(getToast("Dark themed").dataset.xbTheme).toBe("dark");

    document.documentElement.style.colorScheme = "light";
    showToast("Light themed");
    await flushScheduler();
    expect(getToast("Light themed").dataset.xbTheme).toBe("light");
  });

  test("TO-07 concurrent toasts stack inside one persistent region container", async () => {
    showToast("First one");
    await flushScheduler();
    const region = document.querySelector<HTMLElement>(".xb-toast-region");
    expect(region).not.toBeNull();
    expect(region?.classList.contains("xb-root")).toBe(true);
    expect(document.body.contains(region)).toBe(true);
    expect(getToast("First one").parentElement).toBe(region);

    showToast("Second one");
    await flushScheduler();
    expect(document.querySelectorAll(".xb-toast-region")).toHaveLength(1);
    expect(region?.querySelectorAll(".xb-toast")).toHaveLength(2);
  });

  test("TO-08 warning carries role=alertdialog while other types carry role=dialog with aria-labelledby", async () => {
    showToast("Careful now", "warning");
    await flushScheduler();
    const warnToast = getToast("Careful now");
    expect(warnToast.getAttribute("role")).toBe("alertdialog");
    expect(warnToast.getAttribute("aria-labelledby")).toBeTruthy();

    showToast("All good", "success");
    await flushScheduler();
    const okToast = getToast("All good");
    expect(okToast.getAttribute("role")).toBe("dialog");
    expect(okToast.getAttribute("aria-labelledby")).toBeTruthy();
  });

  test("TO-09 toasts are keyboard-focusable", async () => {
    showToast("Tab to me");
    await flushScheduler();
    expect(getToast("Tab to me").tabIndex).toBe(0);
  });

  test("TO-10 Enter dismisses an open toast", async () => {
    showToast("Enter dismiss");
    await flushScheduler();
    const toast = getToast("Enter dismiss");
    await nextAnimationFrame();
    await flushScheduler();
    expect(toast.dataset.state).toBe("open");

    toast.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await flushScheduler();
    expect(toast.dataset.state).toBe("closed");

    await nextAnimationFrame();
    await flushScheduler();
    expect(document.body.contains(toast)).toBe(false);
  });

  test("TO-11 Escape dismisses an open toast; other keys do not", async () => {
    showToast("Escape dismiss");
    await flushScheduler();
    const toast = getToast("Escape dismiss");
    await nextAnimationFrame();
    await flushScheduler();

    toast.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }));
    await flushScheduler();
    expect(toast.dataset.state).toBe("open");

    toast.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await flushScheduler();
    expect(toast.dataset.state).toBe("closed");

    await nextAnimationFrame();
    await flushScheduler();
    expect(document.body.contains(toast)).toBe(false);
  });
});

describe("showWhitelistModal", () => {
  let timers: ManualTimers | null = null;

  beforeEach(() => {
    resetTestEnvironment();
    timers = installManualTimers();
  });

  afterEach(async () => {
    timers?.uninstall();
    timers = null;
    await unmountOverlays();
  });

  test("MD-01 renders the backdrop, dialog, input, and action buttons", () => {
    showWhitelistModal();
    const backdrop = getModal();
    expect(backdrop.classList.contains("xb-root")).toBe(true);
    expect(backdrop.classList.contains("xb-modal-backdrop")).toBe(true);

    const dialog = backdrop.querySelector<HTMLElement>(".xb-modal");
    expect(dialog?.getAttribute("role")).toBe("dialog");
    expect(dialog?.getAttribute("aria-modal")).toBe("true");
    expect(dialog?.getAttribute("aria-label")).toBe("Add user to whitelist");
    expect(backdrop.querySelector("input#xb-username-input")).toBeTruthy();
    expect(backdrop.querySelector("button.xb-modal-confirm")).toBeTruthy();
    expect(backdrop.querySelector("button.xb-modal-cancel")).toBeTruthy();
  });

  test("MD-02 opens on the next animation frame with the detected theme", async () => {
    showWhitelistModal();
    expect(getModal().dataset.state).toBe("closed");
    expect(getModal().dataset.xbTheme).toBe("light");

    await nextAnimationFrame();
    expect(getModal().dataset.state).toBe("open");
  });

  test("MD-03 repeated opens keep a single, fresh modal instance", () => {
    showWhitelistModal();
    const firstInput = document.querySelector<HTMLInputElement>("#xb-username-input");
    expect(firstInput).toBeTruthy();
    if (firstInput) {
      firstInput.value = "draft_user";
    }

    showWhitelistModal();
    expect(document.querySelectorAll("#xblocker-modal")).toHaveLength(1);
    expect(document.querySelector<HTMLInputElement>("#xb-username-input")?.value).toBe("");
  });

  async function typeUsername(input: HTMLInputElement, value: string): Promise<void> {
    input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await flushScheduler();
  }

  test("MD-03b confirming an empty username marks the input invalid until the next edit", async () => {
    showWhitelistModal();
    const input = document.querySelector<HTMLInputElement>("#xb-username-input")!;

    click(document.querySelector<HTMLButtonElement>(".xb-modal-confirm")!);
    await flushScheduler();
    const error = document.getElementById(input.getAttribute("aria-describedby") ?? "")!;
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(error.getAttribute("role")).toBe("alert");
    expect(error.hidden).toBe(false);
    expect(error.textContent).toContain("Enter a username");
    expect(document.getElementById("xb-username-error")?.textContent).toContain("Enter a username");
    expect(document.getElementById("xblocker-modal")).toBeTruthy();

    await typeUsername(input, "someone");
    expect(input.hasAttribute("aria-invalid")).toBe(false);
    expect(error.hidden).toBe(true);
  });

  test("MD-04 confirm persists the trimmed, @-stripped username and closes", async () => {
    showWhitelistModal();
    const input = document.querySelector<HTMLInputElement>("#xb-username-input");
    expect(input).toBeTruthy();
    if (!input) {
      return;
    }
    await typeUsername(input, "  @added_via_modal  ");

    click(document.querySelector<HTMLButtonElement>(".xb-modal-confirm") ?? input);
    await flushScheduler();

    expect(storageFake.data["whitelist"]).toEqual(["added_via_modal"]);
    expect(storageFake.setCalls).toHaveLength(1);
    const [write] = storageFake.setCalls;
    expect(write!["whitelist"]).toEqual(["added_via_modal"]);
    const queued = Object.entries(write!).filter(([key]) => key.startsWith("whitelistOutbox:"));
    expect(queued.map(([, value]) => value)).toEqual([
      {
        handle: "added_via_modal",
        status: "active",
        at: expect.any(Number),
        actionId: expect.any(String),
      },
    ]);
    const toast = getToast("Added @added_via_modal to whitelist");
    expect(toast.dataset.type).toBe("success");
    expect(getModal().dataset.state).toBe("closed");

    timers?.flush();
    await flushScheduler();
    expect(document.getElementById("xblocker-modal")).toBeNull();
  });

  test("MD-05 an already-whitelisted username warns without writing", async () => {
    storageFake.data["whitelist"] = ["dupe_user"];
    showWhitelistModal();
    const input = document.querySelector<HTMLInputElement>("#xb-username-input");
    expect(input).toBeTruthy();
    if (!input) {
      return;
    }
    await typeUsername(input, "@dupe_user");

    click(document.querySelector<HTMLButtonElement>(".xb-modal-confirm") ?? input);
    await flushScheduler();

    expect(storageFake.setCalls).toHaveLength(0);
    const toast = getToast("@dupe_user is already in the whitelist");
    expect(toast.dataset.type).toBe("warning");

    timers?.flush();
    await flushScheduler();
    expect(document.getElementById("xblocker-modal")).toBeNull();
  });

  test("MD-06 blank, @-only, or invalid input keeps the modal open with no storage traffic", async () => {
    showWhitelistModal();
    await nextAnimationFrame();
    await flushScheduler();
    const input = document.querySelector<HTMLInputElement>("#xb-username-input");
    const confirm = document.querySelector<HTMLButtonElement>(".xb-modal-confirm");
    expect(input).toBeTruthy();
    expect(confirm).toBeTruthy();
    if (!input || !confirm) {
      return;
    }

    await typeUsername(input, "   ");
    click(confirm);
    await flushScheduler();

    await typeUsername(input, "@");
    click(confirm);
    await flushScheduler();

    await typeUsername(input, "not a handle");
    click(confirm);
    await flushScheduler();

    expect(storageFake.getCalls).toHaveLength(0);
    expect(storageFake.setCalls).toHaveLength(0);
    expect(getModal().dataset.state).toBe("open");
    expect(timers?.pendingDelays()).toHaveLength(0);
  });

  test("MD-07 Enter submits the username while other keys do not", async () => {
    showWhitelistModal();
    const input = document.querySelector<HTMLInputElement>("#xb-username-input");
    expect(input).toBeTruthy();
    if (!input) {
      return;
    }
    await typeUsername(input, "enter_user");

    input.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }));
    await flushScheduler();
    expect(storageFake.setCalls).toHaveLength(0);

    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await flushScheduler();
    expect(storageFake.data["whitelist"]).toEqual(["enter_user"]);

    timers?.flush();
    await flushScheduler();
    expect(document.getElementById("xblocker-modal")).toBeNull();
  });

  test("MD-08 Escape on the document closes without saving; other keys do not", async () => {
    showWhitelistModal();
    await nextAnimationFrame();
    await flushScheduler();

    document.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }));
    await flushScheduler();
    expect(getModal().dataset.state).toBe("open");

    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await flushScheduler();
    expect(getModal().dataset.state).toBe("closed");

    timers?.flush();
    await flushScheduler();
    expect(document.getElementById("xblocker-modal")).toBeNull();
    expect(storageFake.setCalls).toHaveLength(0);
  });

  test("MD-09 backdrop click closes, but clicks inside the dialog do not", async () => {
    showWhitelistModal();
    await nextAnimationFrame();
    await flushScheduler();
    const backdrop = getModal();
    const dialog = backdrop.querySelector<HTMLElement>(".xb-modal");
    expect(dialog).toBeTruthy();
    if (!dialog) {
      return;
    }

    click(dialog);
    await flushScheduler();
    expect(backdrop.dataset.state).toBe("open");
    expect(timers?.pendingDelays()).toHaveLength(0);

    click(backdrop);
    await flushScheduler();
    expect(backdrop.dataset.state).toBe("closed");

    timers?.flush();
    await flushScheduler();
    expect(document.getElementById("xblocker-modal")).toBeNull();
  });

  test("MD-10 Cancel closes the modal without saving", async () => {
    showWhitelistModal();
    await nextAnimationFrame();
    await flushScheduler();
    const cancel = document.querySelector<HTMLButtonElement>(".xb-modal-cancel");
    expect(cancel).toBeTruthy();
    if (!cancel) {
      return;
    }

    click(cancel);
    await flushScheduler();
    expect(getModal().dataset.state).toBe("closed");

    timers?.flush();
    await flushScheduler();
    expect(document.getElementById("xblocker-modal")).toBeNull();
    expect(storageFake.setCalls).toHaveLength(0);
  });

  test("MD-11 a whitelist read failure warns and keeps the modal open", async () => {
    storageFake.data["whitelist"] = ["existing_user"];
    storageFake.failNextGet = true;
    showWhitelistModal();
    await nextAnimationFrame();
    await flushScheduler();
    const input = document.querySelector<HTMLInputElement>("#xb-username-input");
    expect(input).toBeTruthy();
    if (!input) {
      return;
    }
    await typeUsername(input, "fresh_user");

    click(document.querySelector<HTMLButtonElement>(".xb-modal-confirm") ?? input);
    await flushScheduler();

    expect(storageFake.setCalls).toHaveLength(0);
    expect(storageFake.data["whitelist"]).toEqual(["existing_user"]);
    const toast = getToast("Could not update the whitelist. Try again.");
    expect(toast.dataset.type).toBe("warning");
    expect(getModal().dataset.state).toBe("open");
  });

  test("MD-12 Tab from the last focusable element wraps back to the input", async () => {
    showWhitelistModal();
    await nextAnimationFrame();
    await flushScheduler();
    const input = document.querySelector<HTMLInputElement>("#xb-username-input");
    const confirm = document.querySelector<HTMLButtonElement>(".xb-modal-confirm");
    expect(input).toBeTruthy();
    expect(confirm).toBeTruthy();
    if (!input || !confirm) {
      return;
    }

    confirm.focus();
    expect(document.activeElement).toBe(confirm);

    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }),
    );

    expect(document.activeElement).toBe(input);
  });

  test("MD-13 Shift+Tab from the input wraps focus to Confirm", async () => {
    showWhitelistModal();
    await nextAnimationFrame();
    await flushScheduler();
    const input = document.querySelector<HTMLInputElement>("#xb-username-input");
    const confirm = document.querySelector<HTMLButtonElement>(".xb-modal-confirm");
    expect(input).toBeTruthy();
    expect(confirm).toBeTruthy();
    if (!input || !confirm) {
      return;
    }

    input.focus();
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true }),
    );

    expect(document.activeElement).toBe(confirm);
  });

  test("MD-14 closing the modal restores focus to whatever opened it", async () => {
    const trigger = document.createElement("button");
    document.body.appendChild(trigger);
    trigger.focus();
    expect(document.activeElement).toBe(trigger);

    showWhitelistModal();
    await nextAnimationFrame();
    await flushScheduler();
    expect(document.activeElement).toBe(document.querySelector("#xb-username-input"));

    const cancel = document.querySelector<HTMLButtonElement>(".xb-modal-cancel");
    expect(cancel).toBeTruthy();
    if (!cancel) {
      return;
    }
    click(cancel);
    await flushScheduler();

    expect(document.activeElement).toBe(trigger);
  });

  test("MD-15 a second submit while addToWhitelist is pending is ignored", async () => {
    storageFake.useManualDispatch();
    showWhitelistModal();
    const input = document.querySelector<HTMLInputElement>("#xb-username-input");
    const confirm = document.querySelector<HTMLButtonElement>(".xb-modal-confirm");
    expect(input).toBeTruthy();
    expect(confirm).toBeTruthy();
    if (!input || !confirm) {
      return;
    }
    await typeUsername(input, "guarded_user");

    click(confirm);
    await flushScheduler();
    expect(storageFake.getCalls).toHaveLength(1);

    click(confirm);
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await flushScheduler();
    expect(storageFake.getCalls).toHaveLength(1);

    for (let round = 0; round < 6; round++) {
      storageFake.flush();
      await settleMicrotasks();
    }
    await flushScheduler();

    expect(storageFake.data["whitelist"]).toEqual(["guarded_user"]);
    expect(storageFake.setCalls).toHaveLength(1);
  });

  test("MD-17 a submit that resolves after the modal was already dismissed does not steal focus back", async () => {
    storageFake.useManualDispatch();
    const trigger = document.createElement("button");
    document.body.appendChild(trigger);
    trigger.focus();

    showWhitelistModal();
    const input = document.querySelector<HTMLInputElement>("#xb-username-input");
    const confirm = document.querySelector<HTMLButtonElement>(".xb-modal-confirm");
    expect(input).toBeTruthy();
    expect(confirm).toBeTruthy();
    if (!input || !confirm) {
      return;
    }
    await typeUsername(input, "slow_user");

    click(confirm);
    await flushScheduler();
    expect(storageFake.getCalls).toHaveLength(1);

    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await flushScheduler();
    expect(getModal().dataset.state).toBe("closed");
    expect(document.activeElement).toBe(trigger);

    const elsewhere = document.createElement("input");
    document.body.appendChild(elsewhere);
    elsewhere.focus();
    expect(document.activeElement).toBe(elsewhere);

    for (let round = 0; round < 6; round++) {
      storageFake.flush();
      await settleMicrotasks();
    }
    await flushScheduler();

    expect(storageFake.data["whitelist"]).toEqual(["slow_user"]);
    expect(document.activeElement).toBe(elsewhere);
  });

  test("MD-18 focus moving outside the dialog does not close it", async () => {
    const outside = document.createElement("button");
    document.body.appendChild(outside);
    showWhitelistModal();
    await nextAnimationFrame();
    await flushScheduler();

    outside.focus();
    outside.dispatchEvent(new Event("focusin", { bubbles: true }));
    await flushScheduler();

    expect(getModal().dataset.state).toBe("open");
    expect(document.getElementById("xblocker-modal")).toBeTruthy();
  });

  test("MD-16 close schedules node removal after the shared MODAL_EXIT_MS", async () => {
    showWhitelistModal();
    const cancel = document.querySelector<HTMLButtonElement>(".xb-modal-cancel");
    expect(cancel).toBeTruthy();
    if (!cancel) {
      return;
    }

    click(cancel);
    await flushScheduler();

    expect(timers?.pendingDelays()).toEqual([MODAL_EXIT_MS]);
    timers?.flush();
    await flushScheduler();
    expect(document.getElementById("xblocker-modal")).toBeNull();
  });
});

describe("Overlay Components Story and Play", () => {
  test("OV-01 ToastHost and WhitelistDialog Story and HtmlPlay cover state transitions", async () => {
    const fakeStorage = makeFakeStorageService();
    const toasts: string[] = [];
    const dismissed: string[] = [];
    const toastBusLayer = Layer.succeed(ToastBusService, {
      commands: Stream.make({
        _tag: "Add",
        toast: { id: "t-1", message: "Saved", toastType: "success" },
      }),
      dismiss: (id) =>
        Effect.sync(() => {
          dismissed.push(id);
        }),
    });
    const baseLayer = Layer.mergeAll(
      fakeStorage.layer,
      toastBusLayer,
      OverlayToastService.makeLayer((message, kind) => {
        toasts.push(`${kind}:${message}`);
      }),
      OverlayDomService.noopLayer,
      makeNoopHtmlHostLayer().layer,
      TestHost.layer(),
      TestClock.layer(),
    );
    const appLayer = Layer.mergeAll(baseLayer, Layer.provideMerge(WhitelistDialogLayer, baseLayer));

    await Effect.runPromise(
      Effect.gen(function* () {
        const toastStory = yield* Story.make(ToastHost, { theme: "dark" });
        toastStory.send(ToastHostMessage.ToastDismissRequested({ id: "t-1" }));
        toastStory.resolve(DismissToast, Component.noop);
        toastStory.send(ToastHostMessage.ThemeUpdated({ theme: "light" }));
        expect(toastStory.model.theme).toBe("light");

        const toastPlay = yield* HtmlPlay.make(ToastHost, { theme: "light" });
        yield* TestHost.settle;
        yield* toastPlay.click(Locator.text("Saved"));
        yield* TestHost.settle;
        expect(dismissed).toEqual(["t-1"]);

        const modalStory = yield* Story.make(WhitelistDialog, { theme: "light" });
        modalStory.send(WhitelistDialogMessage.SubmittedForm());
        expect(Option.getOrNull(modalStory.model.validationError)).toContain("Enter a username");
        modalStory.resolve(FocusInvalidUsername, Component.noop);

        modalStory.send(WhitelistDialogMessage.ChangedInput({ value: " @Alice " }));
        modalStory.send(WhitelistDialogMessage.SubmittedForm());
        expect(modalStory.model.phase).toEqual(
          WhitelistDialogPhase.Open({ entered: false, submitting: true }),
        );
        modalStory.keepPending(SubmitWhitelistHandle);
        modalStory.send(WhitelistDialogMessage.SubmittedForm());
        expect(modalStory.pending).toHaveLength(1);
        modalStory.resolve(
          SubmitWhitelistHandle,
          WhitelistDialogMessage.CompletedSubmit({ result: "added" }),
        );
        expect(modalStory.model.phase).toEqual(WhitelistDialogPhase.Closing());
        modalStory.resolve(RestoreOverlayFocus, Component.noop);
        modalStory.resolve(WaitModalExit, WhitelistDialogMessage.ElapsedExit());
        modalStory.resolve(ScheduleModalDismissed, Component.noop);
        expect(modalStory.model.phase).toEqual(WhitelistDialogPhase.Closed());

        modalStory.send(WhitelistDialogMessage.SettledDialog({ open: false }));
        modalStory.resolve(ScheduleModalDismissed, Component.noop);
        modalStory.send(WhitelistDialogMessage.SettledDialog({ open: true }));
        modalStory.send(WhitelistDialogMessage.DismissedDialog());
        modalStory.send(WhitelistDialogMessage.DismissedDialog());

        const play = yield* HtmlPlay.make(WhitelistDialog, {
          theme: "light",
          initialEntered: true,
        });
        yield* play.type(Locator.attr("id", "xb-username-input"), "bob");
        yield* play.click(Locator.text("Add to whitelist"));
        yield* TestHost.settle;
        yield* TestClock.adjust(MODAL_EXIT_MS);
        yield* TestHost.settle;
        expect(toasts).toContain("success:Added @bob to whitelist");
      }).pipe(Effect.scoped, Effect.provide(appLayer)),
    );
  });
});
