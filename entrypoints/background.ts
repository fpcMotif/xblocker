// Background (MV3 service worker) entrypoint: automatic cloud sync.
//
// Watches the outbox the content script fills and drains it to Convex shortly after it
// grows, plus a periodic alarm as a safety net — so cloud state no longer waits for the
// user to open the popup. All scheduling logic lives in packages/sync/background-sync (covered by
// unit tests); this file is the thin chrome wiring.

import { defineBackground } from "wxt/utils/define-background";

import {
  createBackgroundSyncScheduler,
  isSyncedOutboxKey,
  readCloudBackupEnabled,
  runBackgroundCloudSync,
  PERIODIC_SYNC_ALARM,
  PERIODIC_SYNC_MINUTES,
} from "../packages/sync/background-sync";
import { isOpenOptionsMessage } from "./lib/messaging";

export function startBackgroundSync(): void {
  const scheduler = createBackgroundSyncScheduler({
    isEnabled: readCloudBackupEnabled,
    // One debounce/alarm drives every synced collection (blocklist + whitelist).
    sync: () => runBackgroundCloudSync(),
  });

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (
      areaName !== "local" ||
      !Object.entries(changes).some(
        ([key, change]) => isSyncedOutboxKey(key) && change.newValue !== undefined,
      )
    ) {
      return;
    }
    scheduler.onOutboxChanged();
  });

  // chrome.alarms survives service-worker teardown, unlike a plain timer.
  chrome.alarms?.get(PERIODIC_SYNC_ALARM, (alarm) => {
    if (!alarm || alarm.periodInMinutes !== PERIODIC_SYNC_MINUTES) {
      void chrome.alarms?.create(PERIODIC_SYNC_ALARM, { periodInMinutes: PERIODIC_SYNC_MINUTES });
    }
  });
  chrome.alarms?.onAlarm.addListener((alarm) => {
    scheduler.onAlarm(alarm.name);
  });

  // The content-script rail cannot open the options page itself, so it asks the worker to.
  chrome.runtime.onMessage.addListener((message: unknown) => {
    if (isOpenOptionsMessage(message)) {
      void chrome.runtime.openOptionsPage();
    }
  });
}

export default defineBackground(() => {
  startBackgroundSync();
});
