import React, { useEffect, useSyncExternalStore } from "react";
import { registerSW } from "virtual:pwa-register";

/* ---------------------------------------------------------------------------
   Version freshness.

   Why this exists: the shop-floor kiosks (dispatch TV, PPF Room tablet) stay
   logged in for days and never reload, so they kept running whatever bundle
   they first loaded. Nothing in the app ever registered the service worker's
   update flow or re-checked for a new deploy. This module:

   1. registers the service worker (registerType autoUpdate in vite.config.js
      installs + activates a new worker by itself; we only decide WHEN the
      page reloads),
   2. re-checks for a new version every 10 minutes and whenever the tab
      becomes visible / focused again,
   3. as belt and braces for devices whose service worker is broken or stuck,
      fetches /version.json (no-store, never precached) and compares its
      build id with the one baked into the running bundle,
   4. kiosk sessions reload silently once it is safe (offline queue empty,
      nobody touching the screen). Staff sessions reload silently too, but
      only when nothing can be lost: offline queue empty, on the main
      board/list with no dialog or field in use, and either no input for 60s
      or the tab just came back after being hidden for 5+ minutes. There is
      no "tap to update" pill any more.
--------------------------------------------------------------------------- */

// Baked in by vite.config.js (`define`). "dev" under `vite dev` / tests that
// do not go through the build.
/* global __BUILD_ID__ */
export const BUILD_ID = typeof __BUILD_ID__ !== "undefined" ? String(__BUILD_ID__) : "dev";

const CHECK_EVERY_MS = 10 * 60 * 1000;
const MIN_GAP_MS = 30 * 1000; // focus/visibility storms must not hammer the server
const KIOSK_POLL_MS = 10 * 1000;
const KIOSK_IDLE_MS = 20 * 1000; // nobody touched the screen for this long
const KIOSK_BUSY_IDLE_MS = 3 * 60 * 1000; // a car / form is open: wait for a longer pause
const KIOSK_QUEUE_PATIENCE_MS = 2 * 60 * 60 * 1000; // see canReloadNow()
const STAFF_IDLE_MS = 60 * 1000; // staff: no input for this long
const STAFF_HIDDEN_MS = 5 * 60 * 1000; // staff: tab was hidden at least this long
const RELOAD_GUARD_KEY = "mrcap_update_reload_at";
const OFFLINE_QUEUE_KEY = "mrcap_offline_queue"; // same key GarageApp.jsx writes

/* ----- tiny external store (works outside React too) ----- */
let state = { ready: false, reason: null, kiosk: false, busy: false, staffBusy: false };
const listeners = new Set();
const setState = (patch) => {
  const next = { ...state, ...patch };
  if (next.ready === state.ready && next.reason === state.reason && next.kiosk === state.kiosk && next.busy === state.busy && next.staffBusy === state.staffBusy) return;
  state = next;
  listeners.forEach((l) => { try { l(); } catch { /* ignore */ } });
};
const subscribe = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };
const getState = () => state;

// Kiosk = dispatch TV board (/dispatch) or the PPF Room tablet. The PPF Room
// screen lives inside the normal app, so it flags itself via setKioskMode().
const isDispatchPath = () => { try { return window.location.pathname === "/dispatch"; } catch { return false; } };
export function setKioskMode(on) { setState({ kiosk: !!on }); }
// Kiosk screens call this while something is open that shouldn't be yanked
// away (e.g. a PPF car screen with taps being recorded).
export function setKioskBusy(on) { setState({ busy: !!on }); }
// The staff app calls this while anything but the main board/list is showing
// (a job, a form, Team…): a silent reload must never land on top of that.
export function setStaffBusy(on) { setState({ staffBusy: !!on }); }

/* ----- interaction tracking (for "is anyone using the screen right now") ----- */
let lastTouchAt = Date.now();
const noteTouch = () => { lastTouchAt = Date.now(); };

function readQueueLength() {
  try { return (JSON.parse(window.localStorage.getItem(OFFLINE_QUEUE_KEY) || "[]") || []).length; } catch { return 0; }
}

let queueNonEmptySince = 0;
function canReloadNow() {
  const now = Date.now();
  if (readQueueLength() > 0) {
    if (!queueNonEmptySince) queueNonEmptySince = now;
    // Wait for unsynced offline writes to drain. The queue itself lives in
    // localStorage and survives a reload, so if something is truly stuck
    // (e.g. a write the server keeps refusing) we stop holding the kiosk on
    // an old version forever after two hours.
    if (now - queueNonEmptySince < KIOSK_QUEUE_PATIENCE_MS) return false;
  } else {
    queueNonEmptySince = 0;
  }
  const idleFor = now - lastTouchAt;
  if (idleFor < KIOSK_IDLE_MS) return false;
  if (state.busy && idleFor < KIOSK_BUSY_IDLE_MS) return false;
  return true;
}

// Staff sessions: is it safe to reload right now? Never with unsent offline
// writes, never off the main list, never over a dialog or a field in use.
function staffSafeNow() {
  if (readQueueLength() > 0) return false;
  if (state.staffBusy || state.busy) return false;
  try {
    if (document.querySelector('[role="dialog"], [role="alertdialog"], [aria-modal="true"]')) return false;
    const a = document.activeElement;
    if (a && (a.tagName === "INPUT" || a.tagName === "TEXTAREA" || a.tagName === "SELECT" || a.isContentEditable)) return false;
  } catch { /* ignore */ }
  return true;
}
function maybeStaffReload(afterLongHidden) {
  if (!state.ready || state.kiosk || isDispatchPath() || recentlyReloaded()) return;
  if (!staffSafeNow()) return;
  if (afterLongHidden || Date.now() - lastTouchAt >= STAFF_IDLE_MS) applyUpdate();
}

/* ----- applying an update ----- */
let versionMismatch = false; // true when /version.json (not the SW) told us

export async function applyUpdate() {
  try { window.sessionStorage.setItem(RELOAD_GUARD_KEY, String(Date.now())); } catch { /* ignore */ }
  if (versionMismatch) {
    // The service worker didn't deliver the new build (broken / stuck
    // worker). A plain reload would be answered from its stale precache, so
    // drop the worker and caches first; the reloaded page re-registers clean.
    try {
      const regs = (await navigator.serviceWorker?.getRegistrations?.()) || [];
      await Promise.all(regs.map((r) => r.unregister().catch(() => {})));
    } catch { /* ignore */ }
    try {
      const keys = (await window.caches?.keys?.()) || [];
      await Promise.all(keys.map((k) => window.caches.delete(k).catch(() => {})));
    } catch { /* ignore */ }
  }
  window.location.reload();
}

function markReady(reason) {
  if (reason === "version.json") versionMismatch = true;
  if (!state.ready) setState({ ready: true, reason });
}

// Refuse to auto-reload twice within two minutes: if a reload somehow did not
// bring the new build (CDN lag), show the banner / retry later instead of
// looping.
function recentlyReloaded() {
  try { return Date.now() - Number(window.sessionStorage.getItem(RELOAD_GUARD_KEY) || 0) < 2 * 60 * 1000; } catch { return false; }
}

/* ----- checking ----- */
let swReg = null;
let lastCheckAt = 0;

export async function checkForUpdate(force = false) {
  const now = Date.now();
  if (!force && now - lastCheckAt < MIN_GAP_MS) return;
  lastCheckAt = now;
  try { await swReg?.update(); } catch { /* offline / broken worker: the version.json check below still runs */ }
  if (BUILD_ID === "dev") return;
  try {
    const r = await fetch(`/version.json?t=${Date.now()}`, { cache: "no-store" });
    if (!r.ok) return;
    const j = await r.json();
    if (j && typeof j.build === "string" && j.build && j.build !== BUILD_ID) markReady("version.json");
  } catch { /* offline or not JSON (SPA fallback) - ignore */ }
}

let started = false;
export function startUpdateWatcher() {
  if (started || typeof window === "undefined") return;
  started = true;

  ["pointerdown", "keydown", "touchstart", "wheel"].forEach((ev) => window.addEventListener(ev, noteTouch, { passive: true, capture: true }));

  try {
    registerSW({
      immediate: true,
      // autoUpdate mode: a new worker has installed AND activated. We choose
      // when the page follows (banner for staff, quiet reload for kiosks).
      onNeedReload: () => markReady("service-worker"),
      onRegisteredSW: (_url, reg) => { swReg = reg || null; },
      onRegisterError: () => { /* version.json check still covers us */ },
    });
  } catch { /* no service worker support (old WebView) */ }

  let hiddenAt = 0;
  const onWake = () => {
    if (document.visibilityState === "hidden") { hiddenAt = Date.now(); return; }
    if (document.visibilityState !== "visible") return;
    const longHidden = hiddenAt > 0 && Date.now() - hiddenAt >= STAFF_HIDDEN_MS;
    hiddenAt = 0;
    Promise.resolve(checkForUpdate(longHidden)).then(() => { if (longHidden) maybeStaffReload(true); });
  };
  document.addEventListener("visibilitychange", onWake);
  window.addEventListener("focus", onWake);
  window.addEventListener("online", () => checkForUpdate());
  setInterval(() => checkForUpdate(true), CHECK_EVERY_MS);
  setTimeout(() => checkForUpdate(true), 3000);

  // Auto-reload loop: kiosks when nobody is touching the screen; staff when it is
  // provably safe (see staffSafeNow) and they have been idle for a minute.
  setInterval(() => {
    const kiosk = state.kiosk || isDispatchPath();
    if (!state.ready || recentlyReloaded()) return;
    if (kiosk) { if (canReloadNow()) applyUpdate(); return; }
    maybeStaffReload(false);
  }, KIOSK_POLL_MS);

  // Test / support hook: lets a person (or the smoke suite) see the build and poke a check.
  try { window.__mrcapUpdater = { buildId: BUILD_ID, check: () => checkForUpdate(true), getState }; } catch { /* ignore */ }
}

/* ----- React bits ----- */
export function useUpdateState() {
  return useSyncExternalStore(subscribe, getState, getState);
}

// Subtle build id, so a person can tell which version a device is running.
export function BuildStamp({ style }) {
  return (
    <div data-testid="build-stamp" style={{ fontSize: 10, letterSpacing: 0.4, color: "#8A8373", opacity: 0.75, ...style }}>
      Build {BUILD_ID}
    </div>
  );
}

// Keeps a kiosk's screen awake; re-acquires after the tab was hidden (the
// browser releases the lock whenever the page is hidden).
export function useScreenWakeLock() {
  useEffect(() => {
    let released = false;
    let lock = null;
    const request = async () => {
      try {
        if (released || !("wakeLock" in navigator) || document.visibilityState !== "visible") return;
        lock = await navigator.wakeLock.request("screen");
      } catch { /* tolerate rejection - not fatal */ }
    };
    request();
    const onVisible = () => { if (document.visibilityState === "visible") request(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      released = true;
      document.removeEventListener("visibilitychange", onVisible);
      try { lock && lock.release(); } catch { /* ignore */ }
    };
  }, []);
}

// Mounted by a kiosk screen: marks the session as a kiosk (auto-reload) and
// optionally "busy" (something open that shouldn't be yanked away).
export function useKioskMode(busy = false) {
  useEffect(() => { setKioskMode(true); return () => setKioskMode(false); }, []);
  useEffect(() => { setKioskBusy(!!busy); return () => setKioskBusy(false); }, [busy]);
}
