(() => {
  "use strict";

  const APP_NAME = "Quiet Checklists";
  const APP_VERSION = "1.18";
  const SCHEMA_VERSION = 2;
  const STORAGE_KEY = "quiet_checklists_state_v1";
  const CLIENT_KEY = "quiet_checklists_client_v1";
  const SYNC_QUEUE_KEY = "quiet_checklists_sync_queue_v1";
  const SYNC_KIND = "quiet-checklists-ops";

  const app = document.getElementById("app");
  const modalBackdrop = document.getElementById("modalBackdrop");
  const modal = document.getElementById("modal");
  const actionBackdrop = document.getElementById("actionBackdrop");
  const actionSheet = document.getElementById("actionSheet");
  const snackbar = document.getElementById("snackbar");
  const snackbarText = document.getElementById("snackbarText");
  const snackbarUndo = document.getElementById("snackbarUndo");
  const fileFallback = document.getElementById("fileFallback");

  let modalSubmit = null;
  let syncTimer = null;
  let pendingOps = loadPendingOps();
  let sendingOps = false;
  let lastSendAt = 0;
  let sharedOpsSinceRecovery = 0;
  let applyingSnapshot = false;
  let snackbarTimer = null;
  let currentUndo = null;
  let lastSummary = "Checklist updated";
  let pendingItemDrag = null;
  let activeItemDrag = null;
  let dragAutoScrollFrame = null;
  let pendingChecklistDrag = null;
  let activeChecklistDrag = null;
  let checklistDragAutoScrollFrame = null;
  let suppressItemClickUntil = 0;

  const ITEM_LONG_PRESS_MS = 440;
  const ITEM_PRESS_CANCEL_DISTANCE = 10;
  const ITEM_DRAG_EDGE_SIZE = 76;
  const RECOVERY_EVERY_OPS = 24;
  const DEFAULT_SEND_INTERVAL = 10000;
  const DEFAULT_SEND_MAX_SIZE = 128000;
  const LIMITS = { id: 180, listTitle: 120, listDescription: 2000, sectionTitle: 120, itemTitle: 240, itemDetails: 8000 };

  const clientId = getClientId();
  let state = loadState();
  let ui = {
    view: "home",
    currentListId: null,
    homeTab: "active",
    homeSearch: "",
    homeSearchOpen: false,
    listSearch: "",
    listToolsOpen: false,
    expandedItems: new Set()
  };

  function loadPendingOps() {
    try {
      const value = JSON.parse(localStorage.getItem(SYNC_QUEUE_KEY) || "[]");
      return Array.isArray(value) ? value.filter((op) => op && typeof op === "object").slice(-10000) : [];
    } catch (_) { return []; }
  }

  function savePendingOps() {
    try { localStorage.setItem(SYNC_QUEUE_KEY, JSON.stringify(pendingOps)); }
    catch (_) {}
  }

  function getClientId() {
    let id = localStorage.getItem(CLIENT_KEY);
    if (!id) { id = uid("client"); localStorage.setItem(CLIENT_KEY, id); }
    return id;
  }

  function blankState() {
    return { schema: SCHEMA_VERSION, appVersion: APP_VERSION, sync: { lastSerial: 0, deletedLists: Object.create(null), ignoredLists: Object.create(null) }, checklists: [] };
  }

  function loadState() {
    try { return normalizeState(JSON.parse(localStorage.getItem(STORAGE_KEY) || "null") || blankState()); }
    catch (_) { return blankState(); }
  }

  function normalizeState(input) {
    const clean = blankState();
    if (!input || typeof input !== "object") return clean;
    clean.sync.lastSerial = Number(input.sync && input.sync.lastSerial) || 0;
    clean.sync.deletedLists = normalizeTombstones(input.sync && input.sync.deletedLists);
    clean.sync.ignoredLists = normalizeFlags(input.sync && input.sync.ignoredLists);
    clean.checklists = Array.isArray(input.checklists) ? input.checklists.map(normalizeChecklist).filter(Boolean) : [];
    clean.checklists.forEach((list) => { delete clean.sync.deletedLists[list.id]; });
    return clean;
  }

  function boundedString(value, max) { return String(value == null ? "" : value).slice(0, max); }
  function boundedTitle(value, max, fallback) { return boundedString(value, max).trim() || fallback; }
  function boundedId(value, prefix) { return boundedString(value || uid(prefix), LIMITS.id) || uid(prefix); }
  function normalizeTombstones(value) {
    const clean = Object.create(null);
    if (!value || typeof value !== "object" || Array.isArray(value)) return clean;
    Object.keys(value).slice(0, 5000).forEach((key) => {
      const id = boundedString(key, LIMITS.id), at = Number(value[key]) || 0;
      if (id && at > 0) clean[id] = at;
    });
    return clean;
  }
  function normalizeFlags(value) {
    const clean = Object.create(null);
    if (!value || typeof value !== "object" || Array.isArray(value)) return clean;
    Object.keys(value).slice(0, 5000).forEach((key) => { const id = boundedString(key, LIMITS.id); if (id && value[key]) clean[id] = true; });
    return clean;
  }

  function normalizeChecklist(list, index = 0) {
    if (!list || typeof list !== "object") return null;
    const createdAt = Number(list.createdAt) || Date.now();
    const normalized = {
      id: boundedId(list.id, "list"), scope: list.scope === "shared" ? "shared" : "personal",
      title: boundedTitle(list.title || "Untitled checklist", LIMITS.listTitle, "Untitled checklist"),
      description: boundedString(list.description, LIMITS.listDescription), createdAt, updatedAt: Number(list.updatedAt) || createdAt, sharedUpdatedAt: Number(list.sharedUpdatedAt) || Number(list.updatedAt) || createdAt,
      archived: Boolean(list.archived), pinned: Boolean(list.pinned),
      order: Number.isFinite(Number(list.order)) ? Number(list.order) : index,
      sortMode: ["manual", "priority", "added", "due", "alpha"].includes(list.sortMode) ? list.sortMode : "manual",
      showMode: ["all", "open", "completed"].includes(list.showMode) ? list.showMode : "all",
      completedMode: ["bottom", "inplace", "separate"].includes(list.completedMode) ? list.completedMode : "bottom",
      viewMode: ["comfortable", "compact"].includes(list.viewMode) ? list.viewMode : "compact",
      addPosition: ["top", "bottom"].includes(list.addPosition) ? list.addPosition : "bottom",
      syncDeleted: {
        items: normalizeTombstones(list.syncDeleted && list.syncDeleted.items),
        sections: normalizeTombstones(list.syncDeleted && list.syncDeleted.sections)
      },
      sections: Array.isArray(list.sections) ? list.sections.filter((section) => section && typeof section === "object").map((section, sectionIndex) => ({
        id: boundedId(section.id, "section"), title: boundedTitle(section.title, LIMITS.sectionTitle, "Section"),
        order: Number.isFinite(Number(section.order)) ? Number(section.order) : sectionIndex,
        createdAt: Number(section.createdAt) || createdAt,
        updatedAt: Number(section.updatedAt) || Number(section.createdAt) || createdAt
      })) : [],
      items: Array.isArray(list.items) ? list.items.filter((item) => item && typeof item === "object").map((item, itemIndex) => ({
        id: boundedId(item.id, "item"), title: boundedTitle(item.title, LIMITS.itemTitle, "Untitled item"),
        details: boundedString(item.details, LIMITS.itemDetails), priority: ["none", "low", "medium", "high"].includes(item.priority) ? item.priority : "none",
        dueDate: /^\d{4}-\d{2}-\d{2}$/.test(String(item.dueDate || "")) ? String(item.dueDate) : "",
        completed: Boolean(item.completed), completedAt: item.completed ? (Number(item.completedAt) || Number(item.updatedAt) || createdAt) : null,
        createdAt: Number(item.createdAt) || createdAt, updatedAt: Number(item.updatedAt) || Number(item.createdAt) || createdAt,
        sectionId: item.sectionId == null ? null : boundedString(item.sectionId, LIMITS.id),
        order: Number.isFinite(Number(item.order)) ? Number(item.order) : itemIndex
      })) : []
    };
    const validSections = new Set(normalized.sections.map((section) => section.id));
    normalized.items.forEach((item) => { if (item.sectionId && !validSections.has(item.sectionId)) item.sectionId = null; delete normalized.syncDeleted.items[item.id]; });
    normalized.sections.forEach((section) => { delete normalized.syncDeleted.sections[section.id]; });
    normalizeOrders(normalized);
    return normalized;
  }

  function saveState() {
    state.schema = SCHEMA_VERSION;
    state.appVersion = APP_VERSION;
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  }

  function uid(prefix) {
    if (window.crypto && typeof window.crypto.randomUUID === "function") return `${prefix}_${window.crypto.randomUUID()}`;
    return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 9)}`;
  }

  function clone(value) { return JSON.parse(JSON.stringify(value)); }

  function escapeHtml(value) {
    return String(value == null ? "" : value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#039;");
  }

  function isShared(list) { return Boolean(list && list.scope === "shared"); }

  function sharedSnapshot(list) {
    return {
      id: list.id, scope: "shared", title: list.title, description: list.description,
      createdAt: list.createdAt, updatedAt: Number(list.sharedUpdatedAt) || list.updatedAt, sharedUpdatedAt: Number(list.sharedUpdatedAt) || list.updatedAt, archived: list.archived,
      sections: list.sections.slice().sort((a, b) => a.order - b.order).map((section) => ({
        id: section.id, title: section.title, order: section.order, createdAt: section.createdAt, updatedAt: section.updatedAt
      })),
      items: list.items.map((item) => ({
        id: item.id, title: item.title, details: item.details, priority: item.priority, dueDate: item.dueDate,
        completed: item.completed, completedAt: item.completedAt, createdAt: item.createdAt,
        updatedAt: item.updatedAt, sectionId: item.sectionId, order: item.order
      }))
    };
  }

  function sharedBase(list) {
    const base = sharedSnapshot(list);
    base.sections = [];
    base.items = [];
    return base;
  }

  function sameArray(a, b) { return a.length === b.length && a.every((value, index) => value === b[index]); }
  function orderedSectionIds(list) { return list.sections.slice().sort((a, b) => a.order - b.order || a.createdAt - b.createdAt).map((section) => section.id); }
  function orderedItemIds(list, sectionId) { return list.items.filter((item) => item.sectionId === sectionId).sort((a, b) => a.order - b.order || a.createdAt - b.createdAt).map((item) => item.id); }

  function seedSharedListOps(list, at) {
    const ops = [{ type: "share-list", list: sharedBase(list), at }];
    list.sections.slice().sort((a, b) => a.order - b.order).forEach((section) => ops.push({ type: "add-section", listId: list.id, section: clone(section), at }));
    list.items.forEach((item) => ops.push({ type: "add-item", listId: list.id, item: clone(item), at }));
    const sectionIds = orderedSectionIds(list);
    if (sectionIds.length > 1) ops.push({ type: "reorder-sections", listId: list.id, sectionIds, at });
    [null, ...sectionIds].forEach((sectionId) => {
      const itemIds = orderedItemIds(list, sectionId);
      if (itemIds.length > 1) ops.push({ type: "reorder-items", listId: list.id, sectionId, itemIds, at });
    });
    return ops;
  }

  function deriveSharedOps(before, after) {
    const ops = [], at = Date.now();
    const beforeLists = new Map(before.checklists.filter(isShared).map((list) => [list.id, list]));
    const afterLists = new Map(after.checklists.filter(isShared).map((list) => [list.id, list]));
    afterLists.forEach((list, listId) => {
      const old = beforeLists.get(listId);
      if (!old) { ops.push(...seedSharedListOps(list, at)); return; }
      if (old.title !== list.title || old.description !== list.description) ops.push({ type: "edit-list", listId, title: list.title, description: list.description, at });
      if (old.archived !== list.archived) ops.push({ type: list.archived ? "archive-list" : "restore-list", listId, at });
      const oldSections = new Map(old.sections.map((section) => [section.id, section]));
      const newSections = new Map(list.sections.map((section) => [section.id, section]));
      list.sections.forEach((section) => {
        const prior = oldSections.get(section.id);
        if (!prior) ops.push({ type: "add-section", listId, section: clone(section), at });
        else if (prior.title !== section.title) ops.push({ type: "edit-section", listId, sectionId: section.id, title: section.title, at });
      });
      old.sections.forEach((section) => { if (!newSections.has(section.id)) ops.push({ type: "delete-section", listId, sectionId: section.id, at }); });
      const oldSectionOrder = orderedSectionIds(old), newSectionOrder = orderedSectionIds(list);
      if (!sameArray(oldSectionOrder, newSectionOrder)) ops.push({ type: "reorder-sections", listId, sectionIds: newSectionOrder, at });
      const oldItems = new Map(old.items.map((item) => [item.id, item]));
      const newItems = new Map(list.items.map((item) => [item.id, item]));
      list.items.forEach((item) => {
        const prior = oldItems.get(item.id);
        if (!prior) { ops.push({ type: "add-item", listId, item: clone(item), at }); return; }
        if (prior.title !== item.title || prior.details !== item.details || prior.priority !== item.priority || prior.dueDate !== item.dueDate) ops.push({ type: "edit-item", listId, itemId: item.id, title: item.title, details: item.details, priority: item.priority, dueDate: item.dueDate, at });
        if (prior.completed !== item.completed || prior.completedAt !== item.completedAt) ops.push({ type: "check-item", listId, itemId: item.id, completed: item.completed, completedAt: item.completedAt, at });
      });
      old.items.forEach((item) => { if (!newItems.has(item.id)) ops.push({ type: "delete-item", listId, itemId: item.id, at }); });
      const sectionKeys = new Set([null, ...old.sections.map((section) => section.id), ...list.sections.map((section) => section.id)]);
      sectionKeys.forEach((sectionId) => {
        const oldOrder = orderedItemIds(old, sectionId), newOrder = orderedItemIds(list, sectionId);
        if (!sameArray(oldOrder, newOrder)) ops.push({ type: "reorder-items", listId, sectionId, itemIds: newOrder, at });
      });
    });
    beforeLists.forEach((list, listId) => { if (!afterLists.has(listId)) ops.push({ type: "delete-list", listId, at }); });
    return ops;
  }

  function markSharedUpdates(ops) {
    ops.forEach((op) => {
      if (!op || op.recovery || op.type === "sync-request" || op.type === "delete-list") return;
      const listId = op.listId || (op.list && op.list.id);
      const list = getList(boundedString(listId, LIMITS.id));
      if (list && isShared(list)) list.sharedUpdatedAt = Math.max(Number(list.sharedUpdatedAt) || 0, Number(op.at) || Date.now());
    });
  }

  function rememberDeletes(ops) {
    ops.forEach((op) => {
      const at = Number(op.at) || Date.now();
      if (op.type === "delete-list") {
        const listId = boundedString(op.listId, LIMITS.id);
        if (listId) state.sync.deletedLists[listId] = at;
        return;
      }
      const list = getList(boundedString(op.listId, LIMITS.id));
      if (!list || !isShared(list)) return;
      if (op.type === "delete-item") list.syncDeleted.items[boundedString(op.itemId, LIMITS.id)] = at;
      if (op.type === "delete-section") list.syncDeleted.sections[boundedString(op.sectionId, LIMITS.id)] = at;
    });
  }

  function pruneTombstones() {
    state.checklists.forEach((list) => {
      delete state.sync.deletedLists[list.id];
      list.items.forEach((item) => { delete list.syncDeleted.items[item.id]; });
      list.sections.forEach((section) => { delete list.syncDeleted.sections[section.id]; });
    });
  }

  function buildRecoveryOps() {
    const ops = [];
    Object.keys(state.sync.deletedLists).forEach((listId) => ops.push({ type: "delete-list", listId, at: state.sync.deletedLists[listId], recovery: true }));
    state.checklists.filter(isShared).forEach((list) => {
      const at = Number(list.sharedUpdatedAt) || Number(list.updatedAt) || Date.now();
      ops.push({ type: "ensure-list", list: sharedBase(list), at, recovery: true });
      list.sections.slice().sort((a, b) => a.order - b.order).forEach((section) => {
        const sectionAt = Number(section.updatedAt) || Number(section.createdAt) || at;
        ops.push({ type: "add-section", listId: list.id, section: clone(section), at: sectionAt, recovery: true });
        ops.push({ type: "edit-section", listId: list.id, sectionId: section.id, title: section.title, at: sectionAt, recovery: true });
      });
      Object.keys(list.syncDeleted.sections).forEach((sectionId) => ops.push({ type: "delete-section", listId: list.id, sectionId, at: list.syncDeleted.sections[sectionId], recovery: true }));
      const sectionIds = orderedSectionIds(list);
      if (sectionIds.length) ops.push({ type: "reorder-sections", listId: list.id, sectionIds, at, recovery: true });
      list.items.forEach((item) => {
        const itemAt = Number(item.updatedAt) || Number(item.createdAt) || at;
        ops.push({ type: "add-item", listId: list.id, item: clone(item), at: itemAt, recovery: true });
        ops.push({ type: "edit-item", listId: list.id, itemId: item.id, title: item.title, details: item.details, priority: item.priority, dueDate: item.dueDate, at: itemAt, recovery: true });
        ops.push({ type: "check-item", listId: list.id, itemId: item.id, completed: item.completed, completedAt: item.completedAt, at: itemAt, recovery: true });
      });
      Object.keys(list.syncDeleted.items).forEach((itemId) => ops.push({ type: "delete-item", listId: list.id, itemId, at: list.syncDeleted.items[itemId], recovery: true }));
      [null, ...sectionIds].forEach((sectionId) => {
        const itemIds = orderedItemIds(list, sectionId);
        if (itemIds.length) ops.push({ type: "reorder-items", listId: list.id, sectionId, itemIds, at, recovery: true });
      });
    });
    return ops;
  }

  function commit(summary, undoSnapshot = null, undoText = "Change undone", ops = []) {
    lastSummary = summary || "Checklist updated";
    saveState();
    render();
    queueOps(ops, lastSummary);
    if (undoSnapshot) showUndo(undoText, undoSnapshot);
  }

  function mutate(summary, mutation, undoText = null) {
    const before = clone(state);
    mutation();
    const ops = deriveSharedOps(before, state);
    markSharedUpdates(ops);
    rememberDeletes(ops);
    pruneTombstones();
    commit(summary, undoText ? before : null, undoText || "Change undone", ops);
  }

  function localOnlyChange(summary, mutation) {
    mutation();
    lastSummary = summary || "Checklist updated";
    saveState();
    render();
    showMessage(lastSummary);
  }

  function queueOps(ops, summary, recovery = false) {
    if (!ops || !ops.length) return;
    pendingOps.push(...ops);
    lastSummary = summary || lastSummary;
    if (!recovery) {
      sharedOpsSinceRecovery += ops.filter((op) => op.type !== "sync-request").length;
      if (sharedOpsSinceRecovery >= RECOVERY_EVERY_OPS) {
        sharedOpsSinceRecovery = 0;
        pendingOps.push(...buildRecoveryOps());
      }
    }
    savePendingOps();
    flushOps();
  }

  function sendInterval() {
    const value = Number(window.webxdc && window.webxdc.sendUpdateInterval);
    return Number.isFinite(value) && value >= 0 ? value : DEFAULT_SEND_INTERVAL;
  }

  function sendMaxSize() {
    const value = Number(window.webxdc && window.webxdc.sendUpdateMaxSize);
    return Number.isFinite(value) && value > 0 ? value : DEFAULT_SEND_MAX_SIZE;
  }

  function updateObject(ops) {
    return { payload: { kind: SYNC_KIND, schema: SCHEMA_VERSION, source: clientId, ops } };
  }

  function updateSize(ops) {
    return new Blob([JSON.stringify(updateObject(ops))]).size;
  }

  function splitOversizeOp(op) {
    if (op.type === "reorder-items" && Array.isArray(op.itemIds)) {
      return op.itemIds.map((itemId, order) => ({ type: "place-item", listId: op.listId, itemId, sectionId: op.sectionId, order, at: op.at }));
    }
    if (op.type === "reorder-sections" && Array.isArray(op.sectionIds)) {
      return op.sectionIds.map((sectionId, order) => ({ type: "place-section", listId: op.listId, sectionId, order, at: op.at }));
    }
    return null;
  }

  function takeSendBatch() {
    const max = sendMaxSize();
    let count = 0;
    while (count < pendingOps.length && updateSize(pendingOps.slice(0, count + 1)) <= max) count += 1;
    if (count > 0) return pendingOps.splice(0, count);
    const replacement = splitOversizeOp(pendingOps[0]);
    if (replacement && replacement.length) {
      pendingOps.splice(0, 1, ...replacement);
      return takeSendBatch();
    }
    return pendingOps.splice(0, 1);
  }

  function flushOps(force = false) {
    if (sendingOps || !pendingOps.length || !window.webxdc || typeof window.webxdc.sendUpdate !== "function") return;
    clearTimeout(syncTimer);
    const interval = sendInterval();
    const wait = Math.max(0, interval - (Date.now() - lastSendAt));
    if (!force && wait > 0) { syncTimer = setTimeout(flushOps, wait); return; }
    const outgoing = takeSendBatch();
    const update = updateObject(outgoing);
    if (new Blob([JSON.stringify(update)]).size > sendMaxSize()) {
      pendingOps.unshift(...outgoing);
      showMessage("A shared update is too large to send");
      return;
    }
    sendingOps = true;
    lastSendAt = Date.now();
    Promise.resolve(window.webxdc.sendUpdate(update, "")).then(() => {
      sendingOps = false;
      savePendingOps();
      flushOps();
    }).catch(() => {
      pendingOps.unshift(...outgoing);
      savePendingOps();
      sendingOps = false;
      syncTimer = setTimeout(flushOps, Math.max(1000, sendInterval()));
    });
  }

  function requestRecovery() {
    queueOps([{ type: "sync-request", at: Date.now() }], "Sync repair", true);
  }

  function preservePersonalConflict(listId) {
    const existing = getList(listId);
    if (!existing || isShared(existing)) return;
    const newListId = uid("list");
    existing.id = newListId;
    const sectionMap = new Map();
    existing.sections.forEach((section) => { const oldId = section.id; section.id = uid("section"); sectionMap.set(oldId, section.id); });
    existing.items.forEach((item) => { item.id = uid("item"); if (item.sectionId) item.sectionId = sectionMap.get(item.sectionId) || null; });
    if (!applyingSnapshot && ui.currentListId === listId) {
      ui.currentListId = newListId;
      history.replaceState({ view: "list", id: newListId }, "");
    }
  }

  function isIgnoredSharedList(listId) {
    return Boolean(state.sync.ignoredLists && state.sync.ignoredLists[listId]);
  }

  function mergeSharedSnapshot(existing, incoming) {
    const local = { pinned: existing.pinned, order: existing.order, sortMode: existing.sortMode, showMode: existing.showMode, completedMode: existing.completedMode, viewMode: existing.viewMode, addPosition: existing.addPosition };
    if (Number(incoming.sharedUpdatedAt || incoming.updatedAt) >= Number(existing.sharedUpdatedAt || 0)) {
      existing.title = incoming.title;
      existing.description = incoming.description;
      existing.archived = incoming.archived;
      existing.createdAt = incoming.createdAt;
      existing.updatedAt = Math.max(Number(existing.updatedAt) || 0, Number(incoming.updatedAt) || 0);
      existing.sharedUpdatedAt = Number(incoming.sharedUpdatedAt || incoming.updatedAt) || existing.sharedUpdatedAt;
    }
    incoming.sections.forEach((section) => {
      const tombstone = Number(existing.syncDeleted.sections[section.id]) || 0;
      if (tombstone >= Number(section.updatedAt || section.createdAt || 0)) return;
      const localSection = getSection(existing, section.id);
      if (!localSection) existing.sections.push(clone(section));
      else if (Number(section.updatedAt || section.createdAt || 0) >= Number(localSection.updatedAt || localSection.createdAt || 0)) Object.assign(localSection, clone(section));
    });
    incoming.items.forEach((item) => {
      const tombstone = Number(existing.syncDeleted.items[item.id]) || 0;
      if (tombstone >= Number(item.updatedAt || item.createdAt || 0)) return;
      const localItem = getItem(existing, item.id);
      if (!localItem) existing.items.push(clone(item));
      else if (Number(item.updatedAt || item.createdAt || 0) >= Number(localItem.updatedAt || localItem.createdAt || 0)) Object.assign(localItem, clone(item));
    });
    Object.assign(existing, local);
    normalizeOrders(existing);
  }

  function applyShareList(raw, ensureOnly = false) {
    if (!raw || typeof raw !== "object" || !raw.id) return;
    const listId = boundedString(raw.id, LIMITS.id);
    if (!listId || isIgnoredSharedList(listId) || state.sync.deletedLists[listId]) return;
    preservePersonalConflict(listId);
    const existing = getList(listId);
    const incoming = normalizeChecklist({ ...raw, id: listId, scope: "shared", pinned: false, order: nextListOrder() });
    if (!incoming) return;
    if (!existing) { state.checklists.push(incoming); return; }
    if (!isShared(existing)) return;
    if (ensureOnly) {
      if (Number(incoming.sharedUpdatedAt || incoming.updatedAt) >= Number(existing.sharedUpdatedAt || 0)) {
        existing.title = incoming.title;
        existing.description = incoming.description;
        existing.archived = incoming.archived;
        existing.updatedAt = Math.max(Number(existing.updatedAt) || 0, Number(incoming.updatedAt) || 0);
        existing.sharedUpdatedAt = Number(incoming.sharedUpdatedAt || incoming.updatedAt) || existing.sharedUpdatedAt;
      }
      return;
    }
    mergeSharedSnapshot(existing, incoming);
  }

  function applyOperation(op) {
    if (!op || typeof op !== "object") return;
    const at = Number(op.at) || Date.now();
    if (op.type === "share-list") { applyShareList(op.list); return; }
    if (op.type === "ensure-list") { applyShareList(op.list, true); return; }
    const listId = boundedString(op.listId, LIMITS.id);
    if (op.type === "delete-list") {
      if (!listId) return;
      state.sync.deletedLists[listId] = Math.max(Number(state.sync.deletedLists[listId]) || 0, at);
      state.checklists = state.checklists.filter((entry) => entry.id !== listId);
      return;
    }
    if (!listId || isIgnoredSharedList(listId) || state.sync.deletedLists[listId]) return;
    const list = getList(listId);
    if (!list || !isShared(list)) return;
    const recovery = Boolean(op.recovery);
    switch (op.type) {
      case "edit-list":
        if (!recovery || at >= Number(list.sharedUpdatedAt || 0)) {
          list.title = boundedTitle(op.title, LIMITS.listTitle, "Untitled checklist");
          list.description = boundedString(op.description, LIMITS.listDescription);
        }
        break;
      case "archive-list": if (!recovery || at >= Number(list.sharedUpdatedAt || 0)) { list.archived = true; list.pinned = false; } break;
      case "restore-list": if (!recovery || at >= Number(list.sharedUpdatedAt || 0)) list.archived = false; break;
      case "add-section": {
        if (!op.section || !op.section.id) break;
        const sectionId = boundedString(op.section.id, LIMITS.id);
        if (!sectionId) break;
        const sectionAt = Number(op.section.updatedAt) || Number(op.section.createdAt) || at;
        if ((Number(list.syncDeleted.sections[sectionId]) || 0) >= sectionAt) break;
        const existing = getSection(list, sectionId);
        if (!existing) list.sections.push({ id: sectionId, title: boundedTitle(op.section.title, LIMITS.sectionTitle, "Section"), order: Number.isFinite(Number(op.section.order)) ? Number(op.section.order) : list.sections.length, createdAt: Number(op.section.createdAt) || at, updatedAt: sectionAt });
        delete list.syncDeleted.sections[sectionId];
        break;
      }
      case "edit-section": {
        const sectionId = boundedString(op.sectionId, LIMITS.id), section = getSection(list, sectionId);
        if (section && (!recovery || at >= Number(section.updatedAt || section.createdAt || 0))) { section.title = boundedTitle(op.title, LIMITS.sectionTitle, "Section"); section.updatedAt = at; }
        break;
      }
      case "delete-section": {
        const sectionId = boundedString(op.sectionId, LIMITS.id);
        if (!sectionId) break;
        list.syncDeleted.sections[sectionId] = Math.max(Number(list.syncDeleted.sections[sectionId]) || 0, at);
        const section = getSection(list, sectionId);
        if (!section || (recovery && at < Number(section.updatedAt || section.createdAt || 0))) break;
        list.items.forEach((item) => { if (item.sectionId === sectionId) item.sectionId = null; });
        list.sections = list.sections.filter((entry) => entry.id !== sectionId);
        break;
      }
      case "reorder-sections": {
        if (recovery && at < Number(list.sharedUpdatedAt || 0)) break;
        const ids = Array.isArray(op.sectionIds) ? op.sectionIds.map((id) => boundedString(id, LIMITS.id)).filter(Boolean) : [], rank = new Map(ids.map((id, index) => [id, index]));
        list.sections.sort((a, b) => (rank.has(a.id) ? rank.get(a.id) : ids.length + a.order) - (rank.has(b.id) ? rank.get(b.id) : ids.length + b.order));
        list.sections.forEach((section, index) => { section.order = index; }); break;
      }
      case "place-section": {
        const section = getSection(list, boundedString(op.sectionId, LIMITS.id));
        if (section && Number.isFinite(Number(op.order))) section.order = Number(op.order);
        break;
      }
      case "add-item": {
        if (!op.item || !op.item.id) break;
        const itemId = boundedString(op.item.id, LIMITS.id);
        if (!itemId || getItem(list, itemId)) break;
        const itemAt = Number(op.item.updatedAt) || Number(op.item.createdAt) || at;
        if ((Number(list.syncDeleted.items[itemId]) || 0) >= itemAt) break;
        const rawSectionId = op.item.sectionId == null ? null : boundedString(op.item.sectionId, LIMITS.id);
        const sectionId = rawSectionId && getSection(list, rawSectionId) ? rawSectionId : null;
        list.items.push({ id: itemId, title: boundedTitle(op.item.title, LIMITS.itemTitle, "Untitled item"), details: boundedString(op.item.details, LIMITS.itemDetails), priority: ["none", "low", "medium", "high"].includes(op.item.priority) ? op.item.priority : "none", dueDate: /^\d{4}-\d{2}-\d{2}$/.test(String(op.item.dueDate || "")) ? String(op.item.dueDate) : "", completed: Boolean(op.item.completed), completedAt: op.item.completed ? (Number(op.item.completedAt) || at) : null, createdAt: Number(op.item.createdAt) || at, updatedAt: itemAt, sectionId, order: Number.isFinite(Number(op.item.order)) ? Number(op.item.order) : list.items.filter((item) => item.sectionId === sectionId).length });
        delete list.syncDeleted.items[itemId];
        break;
      }
      case "edit-item": {
        const item = getItem(list, boundedString(op.itemId, LIMITS.id));
        if (!item || (recovery && at < Number(item.updatedAt || 0))) break;
        item.title = boundedTitle(op.title, LIMITS.itemTitle, "Untitled item");
        item.details = boundedString(op.details, LIMITS.itemDetails);
        item.priority = ["none", "low", "medium", "high"].includes(op.priority) ? op.priority : "none";
        item.dueDate = /^\d{4}-\d{2}-\d{2}$/.test(String(op.dueDate || "")) ? String(op.dueDate) : "";
        item.updatedAt = Math.max(Number(item.updatedAt) || 0, at); break;
      }
      case "check-item": {
        const item = getItem(list, boundedString(op.itemId, LIMITS.id));
        if (!item || (recovery && at < Number(item.updatedAt || 0))) break;
        item.completed = Boolean(op.completed);
        item.completedAt = item.completed ? (Number(op.completedAt) || at) : null;
        item.updatedAt = Math.max(Number(item.updatedAt) || 0, at); break;
      }
      case "delete-item": {
        const itemId = boundedString(op.itemId, LIMITS.id);
        if (!itemId) break;
        list.syncDeleted.items[itemId] = Math.max(Number(list.syncDeleted.items[itemId]) || 0, at);
        const item = getItem(list, itemId);
        if (!item || (recovery && at < Number(item.updatedAt || 0))) break;
        list.items = list.items.filter((entry) => entry.id !== itemId); break;
      }
      case "reorder-items": {
        if (recovery && at < Number(list.sharedUpdatedAt || 0)) break;
        const rawSection = op.sectionId == null || op.sectionId === "" ? null : boundedString(op.sectionId, LIMITS.id);
        const sectionId = rawSection && getSection(list, rawSection) ? rawSection : null;
        const ids = Array.isArray(op.itemIds) ? op.itemIds.map((id) => boundedString(id, LIMITS.id)).filter(Boolean) : [];
        ids.forEach((id, index) => { const item = getItem(list, id); if (item) { item.sectionId = sectionId; item.order = index; item.updatedAt = Math.max(Number(item.updatedAt) || 0, at); } });
        const placed = new Set(ids);
        list.items.filter((item) => item.sectionId === sectionId && !placed.has(item.id)).sort((a, b) => a.order - b.order || a.createdAt - b.createdAt).forEach((item, index) => { item.order = ids.length + index; });
        break;
      }
      case "place-item": {
        const item = getItem(list, boundedString(op.itemId, LIMITS.id));
        const rawSection = op.sectionId == null || op.sectionId === "" ? null : boundedString(op.sectionId, LIMITS.id);
        if (item && Number.isFinite(Number(op.order))) { item.sectionId = rawSection && getSection(list, rawSection) ? rawSection : null; item.order = Number(op.order); item.updatedAt = Math.max(Number(item.updatedAt) || 0, at); }
        break;
      }
      default: return;
    }
    normalizeOrders(list);
    list.updatedAt = Math.max(Number(list.updatedAt) || 0, at);
    list.sharedUpdatedAt = Math.max(Number(list.sharedUpdatedAt) || 0, at);
  }

  function applyOperationsTo(targetState, ops) {
    const live = state;
    state = targetState;
    applyingSnapshot = true;
    try { ops.forEach(applyOperation); }
    finally { applyingSnapshot = false; state = live; }
  }

  function receiveUpdate(update) {
    const serial = Number(update && update.serial) || 0;
    const previousSerial = Number(state.sync.lastSerial || 0);
    if (serial && serial <= previousSerial) return;
    const payload = update && update.payload;
    let recoveryRequested = false;
    if (payload && payload.kind === SYNC_KIND && Array.isArray(payload.ops)) {
      recoveryRequested = payload.source !== clientId && payload.ops.some((op) => op && op.type === "sync-request");
      if (currentUndo && payload.source !== clientId) applyOperationsTo(currentUndo, payload.ops);
      payload.ops.forEach(applyOperation);
    }
    if (serial) {
      state.sync.lastSerial = serial;
      if (currentUndo && currentUndo.sync) currentUndo.sync.lastSerial = serial;
    }
    saveState();
    if (ui.currentListId && !getList(ui.currentListId)) { ui.view = "home"; ui.currentListId = null; }
    render();
    if (recoveryRequested) queueOps(buildRecoveryOps(), "Sync repair", true);
    if (serial && serial > previousSerial + 1 && (!payload || payload.source !== clientId)) requestRecovery();
  }

  function getList(id) {
    return state.checklists.find((list) => list.id === id) || null;
  }

  function getItem(list, id) {
    return list && list.items.find((item) => item.id === id) || null;
  }

  function getSection(list, id) {
    return list && list.sections.find((section) => section.id === id) || null;
  }

  function counts(list) {
    const total = list.items.length;
    const completed = list.items.filter((item) => item.completed).length;
    return { total, completed, open: total - completed, percent: total ? Math.round((completed / total) * 100) : 0 };
  }

  function normalizeOrders(list) {
    list.sections.sort((a, b) => a.order - b.order || a.createdAt - b.createdAt).forEach((section, index) => { section.order = index; });
    const keys = [null, ...list.sections.map((section) => section.id)];
    keys.forEach((sectionId) => {
      list.items
        .filter((item) => item.sectionId === sectionId)
        .sort((a, b) => a.order - b.order || a.createdAt - b.createdAt)
        .forEach((item, index) => { item.order = index; });
    });
  }

  function nextListOrder() {
    if (!state.checklists.length) return 0;
    return Math.min(...state.checklists.map((list) => list.order)) - 1;
  }

  function touchList(list) {
    list.updatedAt = Date.now();
  }

  function formatDate(iso) {
    if (!iso) return "";
    const date = new Date(`${iso}T12:00:00`);
    return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: date.getFullYear() !== new Date().getFullYear() ? "numeric" : undefined }).format(date);
  }

  function formatTimestamp(timestamp) {
    if (!timestamp) return "";
    return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" }).format(new Date(timestamp));
  }

  function isOverdue(item) {
    if (!item.dueDate || item.completed) return false;
    const today = new Date();
    const localIso = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
    return item.dueDate < localIso;
  }

  function listMatchesSearch(list, query) {
    if (!query) return true;
    const parts = [list.title, list.description, ...list.sections.map((section) => section.title)];
    list.items.forEach((item) => { parts.push(item.title, item.details); });
    const haystack = parts.join("\n").toLocaleLowerCase();
    return haystack.includes(query.toLocaleLowerCase());
  }

  function sortedItems(list, items) {
    const result = items.slice();
    const priorityRank = { high: 0, medium: 1, low: 2, none: 3 };
    switch (list.sortMode) {
      case "priority":
        result.sort((a, b) => priorityRank[a.priority] - priorityRank[b.priority] || a.order - b.order);
        break;
      case "added":
        result.sort((a, b) => b.createdAt - a.createdAt || a.order - b.order);
        break;
      case "due":
        result.sort((a, b) => {
          if (!a.dueDate && !b.dueDate) return a.order - b.order;
          if (!a.dueDate) return 1;
          if (!b.dueDate) return -1;
          return a.dueDate.localeCompare(b.dueDate) || a.order - b.order;
        });
        break;
      case "alpha":
        result.sort((a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: "base" }) || a.order - b.order);
        break;
      default:
        result.sort((a, b) => a.order - b.order || a.createdAt - b.createdAt);
    }
    if (list.showMode === "all" && list.completedMode === "bottom") {
      return [...result.filter((item) => !item.completed), ...result.filter((item) => item.completed)];
    }
    return result;
  }

  function visibleItems(list, completedSubset = null) {
    const query = ui.listSearch.trim().toLocaleLowerCase();
    return list.items.filter((item) => {
      if (completedSubset === true && !item.completed) return false;
      if (completedSubset === false && item.completed) return false;
      if (list.showMode === "open" && item.completed) return false;
      if (list.showMode === "completed" && !item.completed) return false;
      if (query && !`${item.title}\n${item.details}`.toLocaleLowerCase().includes(query)) return false;
      return true;
    });
  }

  function cancelItemDragBeforeRender() {
    clearPendingItemDrag();
    if (!activeItemDrag) return;
    const drag = activeItemDrag;
    activeItemDrag = null;
    if (dragAutoScrollFrame) {
      cancelAnimationFrame(dragAutoScrollFrame);
      dragAutoScrollFrame = null;
    }
    restoreDraggedRow(drag);
  }

  function render() {
    cancelItemDragBeforeRender();
    cancelChecklistDragBeforeRender();
    if (ui.view === "list" && getList(ui.currentListId)) renderChecklist(getList(ui.currentListId));
    else renderHome();
  }

  function headerHtml({ title, subtitle = "", back = false, menuAction = "main-menu", leftAction = "", leftLabel = "" }) {
    return `
      <header class="app-header">
        ${back
          ? `<button type="button" class="family-icon-button" data-action="back-home" aria-label="Back">←</button>`
          : leftAction
            ? `<button type="button" class="family-icon-button home-search-button ${ui.homeSearchOpen ? "active" : ""}" data-action="${leftAction}" aria-label="${escapeHtml(leftLabel)}" aria-pressed="${ui.homeSearchOpen}"></button>`
            : `<div class="header-spacer"></div>`}
        <div class="header-title-wrap">
          <h1 class="app-title">${escapeHtml(title)}</h1>
          ${subtitle ? `<div class="header-subtitle">${escapeHtml(subtitle)}</div>` : ""}
        </div>
        <button type="button" class="family-icon-button" data-action="${menuAction}" aria-label="Menu">⋮</button>
      </header>`;
  }

  function renderHome() {
    ui.view = "home";
    const archived = ui.homeTab === "archived";
    const query = ui.homeSearch.trim();
    const lists = state.checklists
      .filter((list) => list.archived === archived && listMatchesSearch(list, query))
      .sort((a, b) => Number(b.pinned) - Number(a.pinned) || a.order - b.order || b.updatedAt - a.updatedAt);

    const cards = lists.map((list) => {
      const count = counts(list);
      const description = list.description ? `<p class="card-description">${escapeHtml(list.description)}</p>` : "";
      return `
        <article class="checklist-card ${list.pinned ? "pinned" : ""}" data-list-id="${escapeHtml(list.id)}" data-pinned="${list.pinned ? "1" : "0"}" data-drag-checklist="true">
          <div class="card-main" data-action="open-list" data-list-id="${escapeHtml(list.id)}" role="button" tabindex="0">
            <div class="card-title-row">
              <h2 class="card-title">${escapeHtml(list.title)}</h2>
              ${list.pinned ? `<span class="pin-mark" aria-label="Pinned">★</span>` : ""}
              ${isShared(list) ? `<span class="shared-mark">Shared</span>` : ""}
            </div>
            ${description}
            <div class="progress-track"><div class="progress-fill" style="width:${count.percent}%"></div></div>
            <div class="card-meta">${count.open} remaining · ${count.completed} complete${list.items.length ? ` · ${count.percent}%` : ""}${isShared(list) ? " · Shared with chat" : ""}</div>
          </div>
          <div class="card-actions">
            <button type="button" class="family-icon-button" data-action="card-menu" data-list-id="${escapeHtml(list.id)}" aria-label="Checklist actions">⋮</button>
          </div>
        </article>`;
    }).join("");

    const emptyTitle = query ? "No matching checklists" : archived ? "No archived checklists" : "No checklists yet";
    const emptyCopy = query ? "Try a different search term." : archived ? "Archived checklists will appear here." : "Create a checklist and add the first item.";

    app.innerHTML = `
      ${headerHtml({ title: APP_NAME, leftAction: "toggle-home-search", leftLabel: ui.homeSearchOpen ? "Close checklist search" : "Search checklists" })}
      <main class="main-content">
        <div class="home-tools">
          ${ui.homeSearchOpen ? `<div class="search-wrap">
            <input class="search-input family-field" type="search" value="${escapeHtml(ui.homeSearch)}" placeholder="Search all checklists" data-input="home-search" aria-label="Search all checklists">
          </div>` : ""}
          <div class="segmented" aria-label="Checklist status">
            <button type="button" class="${!archived ? "active" : ""}" data-action="home-tab" data-tab="active">Active</button>
            <button type="button" class="${archived ? "active" : ""}" data-action="home-tab" data-tab="archived">Archived</button>
          </div>
        </div>
        <section class="card-list">
          ${cards || `
            <div class="empty-state">
              <div class="empty-symbol">✓</div>
              <h2>${emptyTitle}</h2>
              <p>${emptyCopy}</p>
            </div>`}
        </section>
      </main>
      ${!archived ? `<button type="button" class="fab" data-action="new-list"><span class="fab-plus">＋</span> New checklist</button>` : ""}
    `;
  }

  function renderChecklist(list) {
    const count = counts(list);
    const subtitle = `${count.open} remaining · ${count.completed} complete${isShared(list) ? " · Shared" : ""}`;
    const compactClass = list.viewMode === "compact" ? "compact" : "";
    const renderSeparate = list.showMode === "all" && list.completedMode === "separate";
    const primaryItems = visibleItems(list, renderSeparate ? false : null);
    const completedItems = renderSeparate ? visibleItems(list, true) : [];
    const primaryGroups = renderGroups(list, primaryItems, compactClass, false, renderSeparate);
    const completedGroups = renderSeparate && completedItems.length
      ? `<div class="completed-divider">Completed</div>${renderGroups(list, completedItems, compactClass, true)}`
      : "";
    const noVisible = !primaryItems.length && !completedItems.length;

    app.innerHTML = `
      ${headerHtml({ title: list.title, subtitle, back: true, menuAction: "list-menu" })}
      <main class="main-content list-content ${compactClass}">
        ${ui.listToolsOpen ? `
          <section class="list-tools-panel family-panel">
            ${list.description ? `<p class="list-description">${escapeHtml(list.description)}</p>` : ""}
            <div class="search-wrap">
              <input class="search-input family-field" type="search" value="${escapeHtml(ui.listSearch)}" placeholder="Search this checklist" data-input="list-search" aria-label="Search this checklist">
            </div>
            <div class="control-grid">
              <label class="control-label"><span>Sort</span>
                <select class="select-input small family-field" data-change="list-setting" data-setting="sortMode">
                  ${option("manual", "Manual", list.sortMode)}
                  ${option("priority", "Priority", list.sortMode)}
                  ${option("added", "Date added", list.sortMode)}
                  ${option("due", "Due date", list.sortMode)}
                  ${option("alpha", "A–Z", list.sortMode)}
                </select>
              </label>
              <label class="control-label"><span>Show</span>
                <select class="select-input small family-field" data-change="list-setting" data-setting="showMode">
                  ${option("all", "All", list.showMode)}
                  ${option("open", "Incomplete", list.showMode)}
                  ${option("completed", "Complete", list.showMode)}
                </select>
              </label>
              <label class="control-label"><span>Completed</span>
                <select class="select-input small family-field" data-change="list-setting" data-setting="completedMode" ${list.showMode !== "all" ? "disabled" : ""}>
                  ${option("bottom", "At bottom", list.completedMode)}
                  ${option("inplace", "In place", list.completedMode)}
                  ${option("separate", "Separate", list.completedMode)}
                </select>
              </label>
              <label class="control-label"><span>View</span>
                <select class="select-input small family-field" data-change="list-setting" data-setting="viewMode">
                  ${option("comfortable", "Comfortable", list.viewMode)}
                  ${option("compact", "Compact", list.viewMode)}
                </select>
              </label>
              <label class="control-label"><span>New items</span>
                <select class="select-input small family-field" data-change="list-setting" data-setting="addPosition">
                  ${option("bottom", "Add at bottom", list.addPosition)}
                  ${option("top", "Add at top", list.addPosition)}
                </select>
              </label>
            </div>
            <p class="form-help reorder-help">With Manual sorting, long-press an item and drag it up or down.</p>
            <button type="button" class="button-secondary list-tools-close" data-action="toggle-list-tools">Done</button>
          </section>` : ""}

        <section>
          ${noVisible ? `<div class="no-items">${ui.listSearch ? "No matching items." : list.showMode === "completed" ? "No completed items." : list.showMode === "open" ? "No incomplete items." : "No items yet."}</div>` : primaryGroups + completedGroups}
        </section>
      </main>
      <button type="button" class="fab" data-action="add-items"><span class="fab-plus">＋</span> Add items</button>
    `;
  }

  function option(value, label, current) {
    return `<option value="${value}" ${value === current ? "selected" : ""}>${label}</option>`;
  }

  function renderGroups(list, items, compactClass, completedOnly = false, hideEmptySections = false) {
    const groups = [{ id: null, title: "" }, ...list.sections.slice().sort((a, b) => a.order - b.order)];
    return groups.map((group) => {
      let groupItems = items.filter((item) => item.sectionId === group.id);
      groupItems = sortedItems(list, groupItems);
      const allInGroup = list.items.filter((item) => item.sectionId === group.id);
      const groupOpen = allInGroup.filter((item) => !item.completed).length;
      if (!groupItems.length && (!group.id || ui.listSearch || list.showMode !== "all" || completedOnly || hideEmptySections)) return "";
      const header = group.id ? `
        <div class="section-header">
          <h2 class="section-title">${escapeHtml(group.title)} <span class="section-count">${groupOpen}/${allInGroup.length}</span></h2>
          <button type="button" class="family-icon-button" data-action="section-menu" data-section-id="${escapeHtml(group.id)}" aria-label="Section actions">⋮</button>
        </div>` : "";
      return `
        <section class="group ${compactClass}" data-section-id="${escapeHtml(group.id || "")}">
          ${header}
          <div class="item-list ${compactClass}" data-section-id="${escapeHtml(group.id || "")}" data-drag-scope="${completedOnly ? "completed" : hideEmptySections ? "open" : "all"}">
            ${groupItems.map((item) => renderItem(list, item, compactClass)).join("") || `<div class="no-items">No items in this section.</div>`}
          </div>
        </section>`;
    }).join("");
  }

  function renderItem(list, item, compactClass) {
    const expanded = ui.expandedItems.has(item.id);
    const badges = [];
    if (item.priority !== "none") badges.push(`<span class="badge priority-${item.priority}">${escapeHtml(capitalize(item.priority))} priority</span>`);
    if (item.dueDate) badges.push(`<span class="badge ${isOverdue(item) ? "overdue" : ""}">${isOverdue(item) ? "Overdue · " : "Due · "}${escapeHtml(formatDate(item.dueDate))}</span>`);
    if (item.details && !expanded) badges.push(`<span class="badge">Details</span>`);
    const details = expanded ? `
      ${item.details ? `<div class="item-details">${escapeHtml(item.details)}</div>` : ""}
      <div class="item-meta">Added ${escapeHtml(formatTimestamp(item.createdAt))}${item.completedAt ? ` · Completed ${escapeHtml(formatTimestamp(item.completedAt))}` : ""}</div>` : "";
    return `
      <article class="item-row ${item.completed ? "completed" : ""} ${compactClass}" data-item-id="${escapeHtml(item.id)}">
        <label class="item-check-wrap" aria-label="${item.completed ? "Mark incomplete" : "Mark complete"}">
          <input class="item-check" type="checkbox" ${item.completed ? "checked" : ""} data-change="toggle-item" data-item-id="${escapeHtml(item.id)}">
        </label>
        <div class="item-main" data-action="toggle-details" data-item-id="${escapeHtml(item.id)}" data-drag-item="true" role="button" tabindex="0">
          <div class="item-title">${escapeHtml(item.title)}</div>
          ${badges.length ? `<div class="item-badges">${badges.join("")}</div>` : ""}
          ${details}
        </div>
        <button type="button" class="family-icon-button" data-action="item-menu" data-item-id="${escapeHtml(item.id)}" aria-label="Item actions">⋮</button>
      </article>`;
  }

  function capitalize(value) {
    return value ? value.charAt(0).toUpperCase() + value.slice(1) : "";
  }

  function openModal({ title, body, submitLabel = "Save", closeLabel = "Cancel", onSubmit, destructive = false, hideSubmit = false }) {
    modalSubmit = onSubmit || null;
    modal.innerHTML = `
      <form id="modalForm">
        <div class="modal-header">
          <h2 id="modalTitle" class="modal-title">${escapeHtml(title)}</h2>
          <button type="button" class="family-icon-button" data-action="close-modal" aria-label="Close">×</button>
        </div>
        ${body}
        <div class="modal-actions">
          <button type="button" class="button-secondary" data-action="close-modal">${escapeHtml(closeLabel)}</button>
          ${hideSubmit ? "" : `<button type="submit" class="${destructive ? "button-danger" : ""}">${escapeHtml(submitLabel)}</button>`}
        </div>
      </form>`;
    modalBackdrop.hidden = false;
    requestAnimationFrame(() => {
      const focusable = modal.querySelector("input:not([type=hidden]), textarea, select, button");
      if (focusable) focusable.focus();
    });
  }

  function closeModal() {
    modalBackdrop.hidden = true;
    modal.innerHTML = "";
    modalSubmit = null;
  }

  function openActions(title, buttons) {
    actionSheet.innerHTML = `
      <div class="action-header">
        <h2 id="actionTitle" class="action-title">${escapeHtml(title)}</h2>
        <button type="button" class="family-icon-button" data-action="close-actions" aria-label="Close">×</button>
      </div>
      <div class="action-list">
        ${buttons.map((button) => `<button type="button" data-action="${escapeHtml(button.action)}" ${button.listId ? `data-list-id="${escapeHtml(button.listId)}"` : ""} ${button.itemId ? `data-item-id="${escapeHtml(button.itemId)}"` : ""} ${button.sectionId ? `data-section-id="${escapeHtml(button.sectionId)}"` : ""} class="${button.danger ? "danger" : ""}" ${button.disabled ? "disabled" : ""}>${escapeHtml(button.label)}</button>`).join("")}
      </div>`;
    actionBackdrop.hidden = false;
  }

  function closeActions() {
    actionBackdrop.hidden = true;
    actionSheet.innerHTML = "";
  }

  function showUndo(text, snapshot) {
    currentUndo = snapshot;
    snackbarText.textContent = text;
    snackbarUndo.hidden = false;
    snackbar.hidden = false;
    clearTimeout(snackbarTimer);
    snackbarTimer = setTimeout(hideSnackbar, 6500);
  }

  function showMessage(text) {
    currentUndo = null;
    snackbarText.textContent = text;
    snackbarUndo.hidden = true;
    snackbar.hidden = false;
    clearTimeout(snackbarTimer);
    snackbarTimer = setTimeout(hideSnackbar, 3800);
  }

  function hideSnackbar() {
    snackbar.hidden = true;
    currentUndo = null;
  }

  function undo() {
    if (!currentUndo) return;
    const before = clone(state);
    state = normalizeState(clone(currentUndo));
    currentUndo = null;
    const ops = deriveSharedOps(before, state);
    markSharedUpdates(ops);
    rememberDeletes(ops);
    pruneTombstones();
    commit("Change undone", null, "Change undone", ops);
    showMessage("Change undone");
  }

  function navigateToList(id, push = true) {
    const list = getList(id);
    if (!list) return;
    ui.view = "list";
    ui.currentListId = id;
    ui.listSearch = "";
    ui.listToolsOpen = false;
    ui.expandedItems.clear();
    if (push) history.pushState({ view: "list", id }, "");
    render();
  }

  function navigateHome(push = false) {
    ui.view = "home";
    ui.currentListId = null;
    ui.listSearch = "";
    ui.listToolsOpen = false;
    ui.expandedItems.clear();
    if (push) history.pushState({ view: "home" }, "");
    render();
  }

  function checklistForm(list = null) {
    const editing = Boolean(list);
    const shared = isShared(list);
    openModal({
      title: editing ? "Edit checklist" : "New checklist",
      body: `
        <div class="form-grid">
          <label><span class="field-label">Checklist name</span>
            <input class="text-input family-field" name="title" type="text" maxlength="120" required value="${escapeHtml(list ? list.title : "")}" placeholder="e.g. Canoe trip">
          </label>
          <label><span class="field-label">Description (optional)</span>
            <textarea class="text-area family-field" name="description" maxlength="2000" placeholder="Purpose or notes for this checklist">${escapeHtml(list ? list.description : "")}</textarea>
          </label>
          <label class="checkbox-field"><input type="checkbox" name="pinned" ${list && list.pinned ? "checked" : ""}> Pin this checklist</label>
          <label class="checkbox-field share-toggle"><input type="checkbox" name="shared" ${shared ? "checked" : ""}> Share this checklist with this chat</label>
          <div class="form-help">${shared ? "Turn this off to stop syncing future changes on this device. Previously shared information remains in the chat and on other devices." : "Leave this off for a private checklist stored only on this device. Shared changes are sent through this WebXDC chat."}</div>
        </div>`,
      submitLabel: editing ? "Save changes" : "Create checklist",
      onSubmit: (formData, form) => {
        const title = boundedTitle(formData.get("title"), LIMITS.listTitle, "");
        if (!title) return;
        const share = Boolean(form.elements.shared && form.elements.shared.checked);
        const description = boundedString(formData.get("description"), LIMITS.listDescription);
        const pinned = form.elements.pinned.checked;
        if (editing) {
          if (shared && !share) {
            confirmModal("Stop sharing this checklist?", "A personal copy will remain on this device and will no longer send or receive changes. Existing shared copies and previously transmitted information cannot be removed from other participants.", "Stop sharing", () => {
              stopSharingLocally(list, { title, description, pinned });
            }, false);
            return false;
          }
          mutate("Checklist edited", () => {
            list.title = title;
            list.description = description;
            list.pinned = pinned;
            if (!shared && share) {
              list.scope = "shared";
              delete state.sync.ignoredLists[list.id];
              delete state.sync.deletedLists[list.id];
            }
            touchList(list);
          });
        } else {
          const now = Date.now();
          const newList = normalizeChecklist({
            id: uid("list"), scope: share ? "shared" : "personal", title,
            description, pinned: form.elements.pinned.checked,
            archived: false, order: nextListOrder(), createdAt: now, updatedAt: now, sections: [], items: []
          });
          mutate(share ? "Shared checklist created" : "Checklist created", () => state.checklists.push(newList));
          closeModal();
          navigateToList(newList.id);
          return false;
        }
      }
    });
  }

  function bulkItemForm(list) {
    const sectionOptions = [`<option value="">No section</option>`, ...list.sections.slice().sort((a, b) => a.order - b.order).map((section) => `<option value="${escapeHtml(section.id)}">${escapeHtml(section.title)}</option>`)].join("");
    openModal({
      title: "Add items",
      body: `
        <div class="form-grid">
          <label><span class="field-label">Items — one per line</span>
            <textarea class="text-area family-field bulk-items-input" name="titles" maxlength="12000" required placeholder="Milk&#10;Bread&#10;Coffee"></textarea>
          </label>
          <div class="form-help">Paste or type a list. Each non-empty line becomes a separate checklist item.</div>
          <label><span class="field-label">Section</span>
            <select class="select-input family-field" name="sectionId">${sectionOptions}</select>
          </label>
          <button type="button" class="button-secondary" data-action="add-detailed-item">Add one item with details instead</button>
        </div>`,
      submitLabel: "Add items",
      onSubmit: (formData) => {
        const titles = boundedString(formData.get("titles"), 12000)
          .split(/\r?\n/)
          .map((title) => boundedTitle(title, LIMITS.itemTitle, ""))
          .filter(Boolean)
          .slice(0, 500);
        if (!titles.length) return false;
        const sectionId = boundedString(formData.get("sectionId"), LIMITS.id) || null;
        mutate(titles.length === 1 ? "Item added" : `${titles.length} items added`, () => {
          const siblings = list.items.filter((entry) => entry.sectionId === sectionId);
          const atTop = list.addPosition === "top";
          if (atTop) siblings.forEach((entry) => { entry.order += titles.length; });
          const startOrder = atTop ? 0 : siblings.length;
          const now = Date.now();
          titles.forEach((title, index) => {
            list.items.push({
              id: uid("item"), title, details: "", priority: "none", dueDate: "",
              completed: false, completedAt: null,
              createdAt: now + index, updatedAt: now + index,
              sectionId, order: startOrder + index
            });
          });
          normalizeOrders(list);
          touchList(list);
        });
      }
    });
  }

  function itemForm(list, item = null) {
    const editing = Boolean(item);
    const sectionOptions = [`<option value="">No section</option>`, ...list.sections.slice().sort((a, b) => a.order - b.order).map((section) => `<option value="${escapeHtml(section.id)}" ${item && item.sectionId === section.id ? "selected" : ""}>${escapeHtml(section.title)}</option>`)].join("");
    openModal({
      title: editing ? "Edit item" : "Add item",
      body: `
        <div class="form-grid">
          <label><span class="field-label">Item</span>
            <input class="text-input family-field" name="title" type="text" maxlength="240" required value="${escapeHtml(item ? item.title : "")}" placeholder="What needs to be done?">
          </label>
          <label><span class="field-label">Details (optional)</span>
            <textarea class="text-area family-field" name="details" maxlength="8000" placeholder="Instructions, measurements, notes, links, or other details">${escapeHtml(item ? item.details : "")}</textarea>
          </label>
          <div class="form-row-2">
            <label><span class="field-label">Priority</span>
              <select class="select-input family-field" name="priority">
                ${option("none", "No priority", item ? item.priority : "none")}
                ${option("low", "Low", item ? item.priority : "none")}
                ${option("medium", "Medium", item ? item.priority : "none")}
                ${option("high", "High", item ? item.priority : "none")}
              </select>
            </label>
            <label><span class="field-label">Due date</span>
              <input class="text-input family-field" name="dueDate" type="date" value="${escapeHtml(item ? item.dueDate : "")}">
            </label>
          </div>
          <label><span class="field-label">Section</span>
            <select class="select-input family-field" name="sectionId">${sectionOptions}</select>
          </label>
        </div>`,
      submitLabel: editing ? "Save changes" : "Add item",
      onSubmit: (formData) => {
        const title = boundedTitle(formData.get("title"), LIMITS.itemTitle, "");
        if (!title) return;
        const newSectionId = boundedString(formData.get("sectionId"), LIMITS.id) || null;
        if (editing) {
          mutate("Item edited", () => {
            const oldSectionId = item.sectionId;
            item.title = title;
            item.details = boundedString(formData.get("details"), LIMITS.itemDetails);
            item.priority = ["none", "low", "medium", "high"].includes(String(formData.get("priority") || "none")) ? String(formData.get("priority")) : "none";
            item.dueDate = /^\d{4}-\d{2}-\d{2}$/.test(String(formData.get("dueDate") || "")) ? String(formData.get("dueDate")) : "";
            item.sectionId = newSectionId;
            item.updatedAt = Date.now();
            if (oldSectionId !== newSectionId) {
              const siblings = list.items.filter((entry) => entry.sectionId === newSectionId && entry.id !== item.id);
              item.order = siblings.length;
            }
            normalizeOrders(list);
            touchList(list);
          });
        } else {
          mutate("Item added", () => {
            const siblings = list.items.filter((entry) => entry.sectionId === newSectionId);
            const atTop = list.addPosition === "top";
            if (atTop) siblings.forEach((entry) => { entry.order += 1; });
            const now = Date.now();
            list.items.push({
              id: uid("item"), title,
              details: boundedString(formData.get("details"), LIMITS.itemDetails),
              priority: ["none", "low", "medium", "high"].includes(String(formData.get("priority") || "none")) ? String(formData.get("priority")) : "none",
              dueDate: /^\d{4}-\d{2}-\d{2}$/.test(String(formData.get("dueDate") || "")) ? String(formData.get("dueDate")) : "",
              completed: false, completedAt: null,
              createdAt: now, updatedAt: now,
              sectionId: newSectionId,
              order: atTop ? 0 : siblings.length
            });
            normalizeOrders(list);
            touchList(list);
          });
        }
      }
    });
  }

  function sectionForm(list, section = null) {
    const editing = Boolean(section);
    openModal({
      title: editing ? "Edit section" : "Add section",
      body: `<label><span class="field-label">Section name</span><input class="text-input family-field" name="title" type="text" maxlength="120" required value="${escapeHtml(section ? section.title : "")}" placeholder="e.g. Clothing"></label>`,
      submitLabel: editing ? "Save changes" : "Add section",
      onSubmit: (formData) => {
        const title = boundedTitle(formData.get("title"), LIMITS.sectionTitle, "");
        if (!title) return;
        if (editing) {
          mutate("Section edited", () => {
            section.title = title;
            section.updatedAt = Date.now();
            touchList(list);
          });
        } else {
          mutate("Section added", () => {
            const now = Date.now();
            list.sections.push({ id: uid("section"), title, order: list.sections.length, createdAt: now, updatedAt: now });
            touchList(list);
          });
        }
      }
    });
  }

  function confirmModal(title, message, submitLabel, onConfirm, destructive = true) {
    openModal({
      title,
      body: `<div class="about-copy"><p>${escapeHtml(message)}</p></div>`,
      submitLabel,
      destructive,
      onSubmit: () => onConfirm()
    });
  }

  function duplicateChecklist(source, personalCopy = false) {
    const now = Date.now();
    const sectionMap = new Map();
    const sections = source.sections.map((section) => {
      const id = uid("section");
      sectionMap.set(section.id, id);
      return { ...clone(section), id };
    });
    const items = source.items.map((item) => ({
      ...clone(item),
      id: uid("item"),
      sectionId: item.sectionId ? sectionMap.get(item.sectionId) || null : null,
      completed: personalCopy ? item.completed : false,
      completedAt: personalCopy ? item.completedAt : null,
      createdAt: now,
      updatedAt: now
    }));
    const copy = normalizeChecklist({
      ...clone(source),
      id: uid("list"),
      title: personalCopy ? `${source.title} — Personal copy` : `${source.title} — Copy`,
      scope: "personal",
      archived: false,
      pinned: false,
      order: nextListOrder(),
      createdAt: now,
      updatedAt: now,
      sections,
      items
    });
    mutate(personalCopy ? "Personal copy created" : "Checklist duplicated", () => state.checklists.push(copy));
    return copy;
  }

  function stopSharingLocally(source, overrides = null) {
    if (!source || !isShared(source)) return null;
    const now = Date.now();
    const sectionMap = new Map();
    const sections = source.sections.map((section) => {
      const id = uid("section");
      sectionMap.set(section.id, id);
      return { ...clone(section), id };
    });
    const items = source.items.map((item) => ({
      ...clone(item),
      id: uid("item"),
      sectionId: item.sectionId ? sectionMap.get(item.sectionId) || null : null
    }));
    const replacement = normalizeChecklist({
      ...clone(source),
      ...(overrides || {}),
      id: uid("list"),
      scope: "personal",
      sections,
      items,
      syncDeleted: { items: {}, sections: {} },
      updatedAt: now,
      sharedUpdatedAt: now
    });
    const previousId = source.id;
    localOnlyChange("Sharing stopped on this device", () => {
      const index = state.checklists.findIndex((entry) => entry.id === previousId);
      if (index < 0) return;
      state.checklists[index] = replacement;
      state.sync.ignoredLists[previousId] = true;
      if (ui.currentListId === previousId) {
        ui.currentListId = replacement.id;
        history.replaceState({ view: "list", id: replacement.id }, "");
      }
    });
    return replacement;
  }

  function moveChecklist(list, direction) {
    const peers = state.checklists.filter((entry) => entry.archived === list.archived && entry.pinned === list.pinned).sort((a, b) => a.order - b.order);
    const index = peers.findIndex((entry) => entry.id === list.id);
    const target = peers[index + direction];
    if (!target) return;
    mutate("Checklist reordered", () => {
      const order = list.order;
      list.order = target.order;
      target.order = order;
      list.updatedAt = Date.now();
      target.updatedAt = Date.now();
    });
  }

  function moveSection(list, section, direction) {
    const sections = list.sections.slice().sort((a, b) => a.order - b.order);
    const index = sections.findIndex((entry) => entry.id === section.id);
    const target = sections[index + direction];
    if (!target) return;
    mutate("Section reordered", () => {
      const order = section.order;
      section.order = target.order;
      target.order = order;
      normalizeOrders(list);
      touchList(list);
    });
  }

  function moveItem(list, item, direction) {
    const siblings = list.items.filter((entry) => entry.sectionId === item.sectionId).sort((a, b) => a.order - b.order);
    const index = siblings.findIndex((entry) => entry.id === item.id);
    const target = siblings[index + direction];
    if (!target) return;
    mutate("Item reordered", () => {
      const order = item.order;
      item.order = target.order;
      target.order = order;
      normalizeOrders(list);
      touchList(list);
    });
  }

  function canLongPressReorder(list) {
    return Boolean(
      list &&
      ui.view === "list" &&
      list.sortMode === "manual" &&
      !ui.listSearch.trim()
    );
  }

  function clearPendingItemDrag() {
    if (!pendingItemDrag) return;
    clearTimeout(pendingItemDrag.timer);
    pendingItemDrag = null;
  }

  function dragScopeForRow(row) {
    const itemList = row && row.closest(".item-list");
    return itemList ? String(itemList.dataset.dragScope || "all") : "all";
  }

  function beginItemDrag() {
    if (!pendingItemDrag || activeItemDrag) return;
    const pending = pendingItemDrag;
    pendingItemDrag = null;

    const list = getList(pending.listId);
    const item = getItem(list, pending.itemId);
    const row = pending.row;
    if (!list || !item || !row.isConnected || !canLongPressReorder(list)) return;

    const rect = row.getBoundingClientRect();
    const originalPreviousId = adjacentItemId(row, -1);
    const originalNextId = adjacentItemId(row, 1);
    const placeholder = document.createElement("div");
    placeholder.className = `item-drop-placeholder ${row.classList.contains("compact") ? "compact" : ""}`;
    placeholder.style.height = `${Math.max(34, rect.height)}px`;
    placeholder.setAttribute("aria-hidden", "true");
    row.parentNode.insertBefore(placeholder, row);

    const inlineStyle = row.getAttribute("style");
    row.classList.add("item-dragging");
    row.setAttribute("aria-grabbed", "true");
    row.style.position = "fixed";
    row.style.left = `${rect.left}px`;
    row.style.top = `${rect.top}px`;
    row.style.width = `${rect.width}px`;
    row.style.height = `${rect.height}px`;
    row.style.margin = "0";
    row.style.zIndex = "1000";
    row.style.pointerEvents = "none";
    document.body.appendChild(row);
    document.body.classList.add("item-drag-active");

    activeItemDrag = {
      pointerId: pending.pointerId,
      touchId: pending.touchId == null ? null : pending.touchId,
      inputType: pending.inputType || "pointer",
      listId: pending.listId,
      itemId: pending.itemId,
      row,
      placeholder,
      inlineStyle,
      offsetY: pending.startY - rect.top,
      clientX: pending.startX,
      clientY: pending.startY,
      dragScope: pending.dragScope,
      originalSectionId: item.sectionId,
      originalPreviousId,
      originalNextId
    };

    suppressItemClickUntil = Date.now() + 900;
    if (navigator.vibrate) navigator.vibrate(18);
    updateDraggedItemPosition(pending.startX, pending.startY);
  }

  function updateDraggedItemPosition(clientX, clientY) {
    const drag = activeItemDrag;
    if (!drag) return;
    drag.clientX = clientX;
    drag.clientY = clientY;
    const maxTop = Math.max(0, window.innerHeight - drag.row.getBoundingClientRect().height);
    const top = Math.max(0, Math.min(maxTop, clientY - drag.offsetY));
    drag.row.style.top = `${top}px`;
    updateItemDropTarget(clientX, clientY);
    ensureItemDragAutoScroll();
  }

  function eligibleDropLists() {
    const drag = activeItemDrag;
    if (!drag) return [];
    return Array.from(app.querySelectorAll(".item-list")).filter((listElement) => {
      return String(listElement.dataset.dragScope || "all") === drag.dragScope;
    });
  }

  function nearestDropList(clientY, lists) {
    let best = null;
    let bestDistance = Infinity;
    lists.forEach((listElement) => {
      const rect = listElement.getBoundingClientRect();
      if (rect.bottom < 0 || rect.top > window.innerHeight) return;
      const distance = clientY < rect.top ? rect.top - clientY : clientY > rect.bottom ? clientY - rect.bottom : 0;
      if (distance < bestDistance) {
        bestDistance = distance;
        best = listElement;
      }
    });
    return best;
  }

  function updateItemDropTarget(clientX, clientY) {
    const drag = activeItemDrag;
    if (!drag) return;
    const lists = eligibleDropLists();
    if (!lists.length) return;

    let targetList = null;
    const hit = document.elementFromPoint(clientX, clientY);
    if (hit) {
      const hitList = hit.closest && hit.closest(".item-list");
      if (hitList && lists.includes(hitList)) targetList = hitList;
    }
    if (!targetList) targetList = nearestDropList(clientY, lists);
    if (!targetList) return;

    const rows = Array.from(targetList.querySelectorAll(".item-row[data-item-id]"));
    if (!rows.length) {
      targetList.appendChild(drag.placeholder);
      return;
    }

    let candidate = rows[rows.length - 1];
    let insertBefore = false;
    for (const row of rows) {
      const rect = row.getBoundingClientRect();
      const middle = rect.top + rect.height / 2;
      if (clientY < middle) {
        candidate = row;
        insertBefore = true;
        break;
      }
    }

    if (insertBefore) targetList.insertBefore(drag.placeholder, candidate);
    else targetList.insertBefore(drag.placeholder, candidate.nextSibling);
  }

  function ensureItemDragAutoScroll() {
    if (!activeItemDrag || dragAutoScrollFrame) return;
    dragAutoScrollFrame = requestAnimationFrame(runItemDragAutoScroll);
  }

  function runItemDragAutoScroll() {
    dragAutoScrollFrame = null;
    const drag = activeItemDrag;
    if (!drag) return;

    const y = drag.clientY;
    let delta = 0;
    if (y < ITEM_DRAG_EDGE_SIZE) {
      delta = -Math.ceil((ITEM_DRAG_EDGE_SIZE - y) / 5);
    } else if (y > window.innerHeight - ITEM_DRAG_EDGE_SIZE) {
      delta = Math.ceil((y - (window.innerHeight - ITEM_DRAG_EDGE_SIZE)) / 5);
    }
    delta = Math.max(-18, Math.min(18, delta));

    if (delta) {
      window.scrollBy(0, delta);
      updateItemDropTarget(drag.clientX, drag.clientY);
      dragAutoScrollFrame = requestAnimationFrame(runItemDragAutoScroll);
    }
  }

  function adjacentItemId(element, direction) {
    let sibling = element;
    while (sibling) {
      sibling = direction < 0 ? sibling.previousElementSibling : sibling.nextElementSibling;
      if (sibling && sibling.matches(".item-row[data-item-id]")) return sibling.dataset.itemId || null;
    }
    return null;
  }

  function restoreDraggedRow(drag) {
    if (!drag) return;
    if (drag.placeholder && drag.placeholder.isConnected) drag.placeholder.replaceWith(drag.row);
    else if (drag.row && drag.row.isConnected) drag.row.remove();
    drag.row.classList.remove("item-dragging");
    drag.row.removeAttribute("aria-grabbed");
    if (drag.inlineStyle == null) drag.row.removeAttribute("style");
    else drag.row.setAttribute("style", drag.inlineStyle);
    document.body.classList.remove("item-drag-active");
  }

  function reorderItemFromDrop(list, item, targetSectionId, previousId, nextId) {
    const oldSectionId = item.sectionId;
    const targetItems = list.items
      .filter((entry) => entry.id !== item.id && entry.sectionId === targetSectionId)
      .sort((a, b) => a.order - b.order || a.createdAt - b.createdAt);

    let insertAt = targetItems.length;
    if (nextId) {
      const nextIndex = targetItems.findIndex((entry) => entry.id === nextId);
      if (nextIndex >= 0) insertAt = nextIndex;
    } else if (previousId) {
      const previousIndex = targetItems.findIndex((entry) => entry.id === previousId);
      if (previousIndex >= 0) insertAt = previousIndex + 1;
    } else {
      insertAt = 0;
    }

    item.sectionId = targetSectionId;
    targetItems.splice(insertAt, 0, item);
    targetItems.forEach((entry, index) => { entry.order = index; });

    if (oldSectionId !== targetSectionId) {
      list.items
        .filter((entry) => entry.id !== item.id && entry.sectionId === oldSectionId)
        .sort((a, b) => a.order - b.order || a.createdAt - b.createdAt)
        .forEach((entry, index) => { entry.order = index; });
    }

    item.updatedAt = Date.now();
    normalizeOrders(list);
    touchList(list);
  }

  function finishItemDrag(cancelled = false) {
    const drag = activeItemDrag;
    activeItemDrag = null;
    if (dragAutoScrollFrame) {
      cancelAnimationFrame(dragAutoScrollFrame);
      dragAutoScrollFrame = null;
    }
    if (!drag) return;

    const list = getList(drag.listId);
    const item = getItem(list, drag.itemId);
    const targetList = drag.placeholder && drag.placeholder.closest(".item-list");
    const previousId = drag.placeholder ? adjacentItemId(drag.placeholder, -1) : null;
    const nextId = drag.placeholder ? adjacentItemId(drag.placeholder, 1) : null;
    const targetSectionId = targetList && targetList.dataset.sectionId ? targetList.dataset.sectionId : null;

    restoreDraggedRow(drag);
    suppressItemClickUntil = Date.now() + 600;

    if (cancelled || !list || !item || !targetList) {
      render();
      return;
    }

    const unchanged =
      drag.originalSectionId === targetSectionId &&
      drag.originalPreviousId === previousId &&
      drag.originalNextId === nextId;

    if (unchanged) {
      render();
      return;
    }

    mutate("Item reordered", () => {
      reorderItemFromDrop(list, item, targetSectionId, previousId, nextId);
    }, "Item reorder undone");
  }

  function handleItemPointerDown(event) {
    if (event.pointerType === "touch") return;
    if (event.button !== undefined && event.button !== 0) return;
    if (event.isPrimary === false || activeItemDrag || pendingItemDrag) return;
    if (!event.target.closest("[data-drag-item]")) return;
    if (event.target.closest("button, input, select, textarea, label, a")) return;

    const row = event.target.closest(".item-row[data-item-id]");
    const list = getList(ui.currentListId);
    if (!row || !canLongPressReorder(list)) return;

    pendingItemDrag = {
      pointerId: event.pointerId,
      touchId: null,
      inputType: "pointer",
      listId: list.id,
      itemId: row.dataset.itemId,
      row,
      startX: event.clientX,
      startY: event.clientY,
      dragScope: dragScopeForRow(row),
      timer: setTimeout(beginItemDrag, ITEM_LONG_PRESS_MS)
    };
  }

  function handleItemPointerMove(event) {
    if (pendingItemDrag && event.pointerId === pendingItemDrag.pointerId) {
      const distance = Math.hypot(event.clientX - pendingItemDrag.startX, event.clientY - pendingItemDrag.startY);
      if (distance > ITEM_PRESS_CANCEL_DISTANCE) clearPendingItemDrag();
      return;
    }
    if (!activeItemDrag || event.pointerId !== activeItemDrag.pointerId) return;
    event.preventDefault();
    updateDraggedItemPosition(event.clientX, event.clientY);
  }

  function handleItemPointerUp(event) {
    if (pendingItemDrag && event.pointerId === pendingItemDrag.pointerId) {
      clearPendingItemDrag();
      return;
    }
    if (!activeItemDrag || event.pointerId !== activeItemDrag.pointerId) return;
    event.preventDefault();
    finishItemDrag(false);
  }

  function handleItemPointerCancel(event) {
    if (pendingItemDrag && event.pointerId === pendingItemDrag.pointerId) clearPendingItemDrag();
    if (activeItemDrag && event.pointerId === activeItemDrag.pointerId) finishItemDrag(true);
  }

  function touchById(touchList, identifier) {
    return Array.from(touchList || []).find((touch) => touch.identifier === identifier) || null;
  }

  function handleItemTouchStart(event) {
    if (event.touches.length !== 1 || activeItemDrag || pendingItemDrag) return;
    if (!event.target.closest("[data-drag-item]")) return;
    if (event.target.closest("button, input, select, textarea, label, a")) return;

    const row = event.target.closest(".item-row[data-item-id]");
    const list = getList(ui.currentListId);
    const touch = event.changedTouches[0];
    if (!row || !touch || !canLongPressReorder(list)) return;

    pendingItemDrag = {
      pointerId: null,
      touchId: touch.identifier,
      inputType: "touch",
      listId: list.id,
      itemId: row.dataset.itemId,
      row,
      startX: touch.clientX,
      startY: touch.clientY,
      dragScope: dragScopeForRow(row),
      timer: setTimeout(beginItemDrag, ITEM_LONG_PRESS_MS)
    };
  }

  function handleItemTouchMove(event) {
    if (pendingItemDrag && pendingItemDrag.inputType === "touch") {
      const touch = touchById(event.touches, pendingItemDrag.touchId);
      if (!touch) return;
      const distance = Math.hypot(touch.clientX - pendingItemDrag.startX, touch.clientY - pendingItemDrag.startY);
      if (distance > ITEM_PRESS_CANCEL_DISTANCE) clearPendingItemDrag();
      return;
    }
    if (!activeItemDrag || activeItemDrag.inputType !== "touch") return;
    const touch = touchById(event.touches, activeItemDrag.touchId);
    if (!touch) return;
    event.preventDefault();
    updateDraggedItemPosition(touch.clientX, touch.clientY);
  }

  function handleItemTouchEnd(event) {
    if (pendingItemDrag && pendingItemDrag.inputType === "touch") {
      const touch = touchById(event.changedTouches, pendingItemDrag.touchId);
      if (touch) clearPendingItemDrag();
      return;
    }
    if (!activeItemDrag || activeItemDrag.inputType !== "touch") return;
    const touch = touchById(event.changedTouches, activeItemDrag.touchId);
    if (!touch) return;
    event.preventDefault();
    finishItemDrag(false);
  }

  function handleItemTouchCancel(event) {
    if (pendingItemDrag && pendingItemDrag.inputType === "touch" && touchById(event.changedTouches, pendingItemDrag.touchId)) clearPendingItemDrag();
    if (activeItemDrag && activeItemDrag.inputType === "touch" && touchById(event.changedTouches, activeItemDrag.touchId)) finishItemDrag(true);
  }

  function canLongPressReorderChecklists() {
    return Boolean(ui.view === "home" && !ui.homeSearch.trim());
  }

  function clearPendingChecklistDrag() {
    if (!pendingChecklistDrag) return;
    clearTimeout(pendingChecklistDrag.timer);
    pendingChecklistDrag = null;
  }

  function cancelChecklistDragBeforeRender() {
    clearPendingChecklistDrag();
    if (!activeChecklistDrag) return;
    const drag = activeChecklistDrag;
    activeChecklistDrag = null;
    if (checklistDragAutoScrollFrame) {
      cancelAnimationFrame(checklistDragAutoScrollFrame);
      checklistDragAutoScrollFrame = null;
    }
    restoreDraggedChecklist(drag);
  }

  function adjacentChecklistId(element, direction, pinned) {
    let sibling = element;
    while (sibling) {
      sibling = direction < 0 ? sibling.previousElementSibling : sibling.nextElementSibling;
      if (sibling && sibling.matches(`.checklist-card[data-list-id][data-pinned="${pinned}"]`)) return sibling.dataset.listId || null;
    }
    return null;
  }

  function beginChecklistDrag() {
    if (!pendingChecklistDrag || activeChecklistDrag) return;
    const pending = pendingChecklistDrag;
    pendingChecklistDrag = null;
    const list = getList(pending.listId);
    const card = pending.card;
    if (!list || !card || !card.isConnected || !canLongPressReorderChecklists()) return;

    const rect = card.getBoundingClientRect();
    const pinned = list.pinned ? "1" : "0";
    const placeholder = document.createElement("div");
    placeholder.className = "checklist-drop-placeholder";
    placeholder.style.height = `${Math.max(58, rect.height)}px`;
    placeholder.dataset.pinned = pinned;
    placeholder.setAttribute("aria-hidden", "true");
    card.parentNode.insertBefore(placeholder, card);

    const inlineStyle = card.getAttribute("style");
    card.classList.add("checklist-dragging");
    card.setAttribute("aria-grabbed", "true");
    card.style.position = "fixed";
    card.style.left = `${rect.left}px`;
    card.style.top = `${rect.top}px`;
    card.style.width = `${rect.width}px`;
    card.style.height = `${rect.height}px`;
    card.style.margin = "0";
    card.style.zIndex = "1000";
    card.style.pointerEvents = "none";
    document.body.appendChild(card);
    document.body.classList.add("checklist-drag-active");

    activeChecklistDrag = {
      pointerId: pending.pointerId,
      touchId: pending.touchId == null ? null : pending.touchId,
      inputType: pending.inputType || "pointer",
      listId: list.id,
      pinned,
      card,
      placeholder,
      inlineStyle,
      offsetY: pending.startY - rect.top,
      clientX: pending.startX,
      clientY: pending.startY,
      originalPreviousId: adjacentChecklistId(placeholder, -1, pinned),
      originalNextId: adjacentChecklistId(placeholder, 1, pinned)
    };

    suppressItemClickUntil = Date.now() + 900;
    if (navigator.vibrate) navigator.vibrate(18);
    updateDraggedChecklistPosition(pending.startX, pending.startY);
  }

  function updateDraggedChecklistPosition(clientX, clientY) {
    const drag = activeChecklistDrag;
    if (!drag) return;
    drag.clientX = clientX;
    drag.clientY = clientY;
    const height = drag.card.getBoundingClientRect().height;
    const maxTop = Math.max(0, window.innerHeight - height);
    drag.card.style.top = `${Math.max(0, Math.min(maxTop, clientY - drag.offsetY))}px`;
    updateChecklistDropTarget(clientY);
    ensureChecklistDragAutoScroll();
  }

  function updateChecklistDropTarget(clientY) {
    const drag = activeChecklistDrag;
    if (!drag) return;
    const container = app.querySelector(".card-list");
    if (!container) return;
    const cards = Array.from(container.querySelectorAll(`.checklist-card[data-pinned="${drag.pinned}"]`));
    if (!cards.length) return;
    let candidate = cards[cards.length - 1];
    let before = false;
    for (const card of cards) {
      const rect = card.getBoundingClientRect();
      if (clientY < rect.top + rect.height / 2) {
        candidate = card;
        before = true;
        break;
      }
    }
    if (before) container.insertBefore(drag.placeholder, candidate);
    else container.insertBefore(drag.placeholder, candidate.nextSibling);
  }

  function ensureChecklistDragAutoScroll() {
    if (!activeChecklistDrag || checklistDragAutoScrollFrame) return;
    checklistDragAutoScrollFrame = requestAnimationFrame(runChecklistDragAutoScroll);
  }

  function runChecklistDragAutoScroll() {
    checklistDragAutoScrollFrame = null;
    const drag = activeChecklistDrag;
    if (!drag) return;
    const y = drag.clientY;
    let delta = 0;
    if (y < ITEM_DRAG_EDGE_SIZE) delta = -Math.ceil((ITEM_DRAG_EDGE_SIZE - y) / 5);
    else if (y > window.innerHeight - ITEM_DRAG_EDGE_SIZE) delta = Math.ceil((y - (window.innerHeight - ITEM_DRAG_EDGE_SIZE)) / 5);
    delta = Math.max(-18, Math.min(18, delta));
    if (delta) {
      window.scrollBy(0, delta);
      updateChecklistDropTarget(drag.clientY);
      checklistDragAutoScrollFrame = requestAnimationFrame(runChecklistDragAutoScroll);
    }
  }

  function restoreDraggedChecklist(drag) {
    if (!drag) return;
    if (drag.placeholder && drag.placeholder.isConnected) drag.placeholder.replaceWith(drag.card);
    else if (drag.card && drag.card.isConnected) drag.card.remove();
    drag.card.classList.remove("checklist-dragging");
    drag.card.removeAttribute("aria-grabbed");
    if (drag.inlineStyle == null) drag.card.removeAttribute("style");
    else drag.card.setAttribute("style", drag.inlineStyle);
    document.body.classList.remove("checklist-drag-active");
  }

  function reorderChecklistFromDrop(list, previousId, nextId) {
    const peers = state.checklists
      .filter((entry) => entry.id !== list.id && entry.archived === list.archived && entry.pinned === list.pinned)
      .sort((a, b) => a.order - b.order || a.createdAt - b.createdAt);
    let insertAt = peers.length;
    if (nextId) {
      const index = peers.findIndex((entry) => entry.id === nextId);
      if (index >= 0) insertAt = index;
    } else if (previousId) {
      const index = peers.findIndex((entry) => entry.id === previousId);
      if (index >= 0) insertAt = index + 1;
    } else insertAt = 0;
    peers.splice(insertAt, 0, list);
    peers.forEach((entry, index) => { entry.order = index; });
  }

  function finishChecklistDrag(cancelled = false) {
    const drag = activeChecklistDrag;
    activeChecklistDrag = null;
    if (checklistDragAutoScrollFrame) {
      cancelAnimationFrame(checklistDragAutoScrollFrame);
      checklistDragAutoScrollFrame = null;
    }
    if (!drag) return;
    const list = getList(drag.listId);
    const previousId = drag.placeholder ? adjacentChecklistId(drag.placeholder, -1, drag.pinned) : null;
    const nextId = drag.placeholder ? adjacentChecklistId(drag.placeholder, 1, drag.pinned) : null;
    restoreDraggedChecklist(drag);
    suppressItemClickUntil = Date.now() + 600;
    if (cancelled || !list) {
      render();
      return;
    }
    if (drag.originalPreviousId === previousId && drag.originalNextId === nextId) {
      render();
      return;
    }
    mutate("Checklist reordered", () => reorderChecklistFromDrop(list, previousId, nextId), "Checklist reorder undone");
  }

  function handleChecklistPointerDown(event) {
    if (event.pointerType === "touch") return;
    if (event.button !== undefined && event.button !== 0) return;
    if (event.isPrimary === false || activeChecklistDrag || pendingChecklistDrag) return;
    if (!event.target.closest("[data-drag-checklist]")) return;
    if (event.target.closest("button, input, select, textarea, label, a")) return;
    const card = event.target.closest(".checklist-card[data-list-id]");
    if (!card || !canLongPressReorderChecklists()) return;
    pendingChecklistDrag = {
      pointerId: event.pointerId,
      touchId: null,
      inputType: "pointer",
      listId: card.dataset.listId,
      card,
      startX: event.clientX,
      startY: event.clientY,
      timer: setTimeout(beginChecklistDrag, ITEM_LONG_PRESS_MS)
    };
  }

  function handleChecklistPointerMove(event) {
    if (pendingChecklistDrag && event.pointerId === pendingChecklistDrag.pointerId) {
      if (Math.hypot(event.clientX - pendingChecklistDrag.startX, event.clientY - pendingChecklistDrag.startY) > ITEM_PRESS_CANCEL_DISTANCE) clearPendingChecklistDrag();
      return;
    }
    if (!activeChecklistDrag || event.pointerId !== activeChecklistDrag.pointerId) return;
    event.preventDefault();
    updateDraggedChecklistPosition(event.clientX, event.clientY);
  }

  function handleChecklistPointerUp(event) {
    if (pendingChecklistDrag && event.pointerId === pendingChecklistDrag.pointerId) {
      clearPendingChecklistDrag();
      return;
    }
    if (!activeChecklistDrag || event.pointerId !== activeChecklistDrag.pointerId) return;
    event.preventDefault();
    finishChecklistDrag(false);
  }

  function handleChecklistPointerCancel(event) {
    if (pendingChecklistDrag && event.pointerId === pendingChecklistDrag.pointerId) clearPendingChecklistDrag();
    if (activeChecklistDrag && event.pointerId === activeChecklistDrag.pointerId) finishChecklistDrag(true);
  }

  function handleChecklistTouchStart(event) {
    if (event.touches.length !== 1 || activeChecklistDrag || pendingChecklistDrag) return;
    if (!event.target.closest("[data-drag-checklist]")) return;
    if (event.target.closest("button, input, select, textarea, label, a")) return;
    const card = event.target.closest(".checklist-card[data-list-id]");
    const touch = event.changedTouches[0];
    if (!card || !touch || !canLongPressReorderChecklists()) return;
    pendingChecklistDrag = {
      pointerId: null,
      touchId: touch.identifier,
      inputType: "touch",
      listId: card.dataset.listId,
      card,
      startX: touch.clientX,
      startY: touch.clientY,
      timer: setTimeout(beginChecklistDrag, ITEM_LONG_PRESS_MS)
    };
  }

  function handleChecklistTouchMove(event) {
    if (pendingChecklistDrag && pendingChecklistDrag.inputType === "touch") {
      const touch = touchById(event.touches, pendingChecklistDrag.touchId);
      if (!touch) return;
      if (Math.hypot(touch.clientX - pendingChecklistDrag.startX, touch.clientY - pendingChecklistDrag.startY) > ITEM_PRESS_CANCEL_DISTANCE) clearPendingChecklistDrag();
      return;
    }
    if (!activeChecklistDrag || activeChecklistDrag.inputType !== "touch") return;
    const touch = touchById(event.touches, activeChecklistDrag.touchId);
    if (!touch) return;
    event.preventDefault();
    updateDraggedChecklistPosition(touch.clientX, touch.clientY);
  }

  function handleChecklistTouchEnd(event) {
    if (pendingChecklistDrag && pendingChecklistDrag.inputType === "touch") {
      if (touchById(event.changedTouches, pendingChecklistDrag.touchId)) clearPendingChecklistDrag();
      return;
    }
    if (!activeChecklistDrag || activeChecklistDrag.inputType !== "touch") return;
    if (!touchById(event.changedTouches, activeChecklistDrag.touchId)) return;
    event.preventDefault();
    finishChecklistDrag(false);
  }

  function handleChecklistTouchCancel(event) {
    if (pendingChecklistDrag && pendingChecklistDrag.inputType === "touch" && touchById(event.changedTouches, pendingChecklistDrag.touchId)) clearPendingChecklistDrag();
    if (activeChecklistDrag && activeChecklistDrag.inputType === "touch" && touchById(event.changedTouches, activeChecklistDrag.touchId)) finishChecklistDrag(true);
  }

  function moveCopyItemForm(sourceList, item) {
    const destinations = [];
    state.checklists.filter((list) => !list.archived).sort((a, b) => a.order - b.order).forEach((list) => {
      destinations.push(`<option value="${escapeHtml(list.id)}|" ${list.id === sourceList.id && !item.sectionId ? "selected" : ""}>${escapeHtml(list.title)} — No section</option>`);
      list.sections.slice().sort((a, b) => a.order - b.order).forEach((section) => {
        destinations.push(`<option value="${escapeHtml(list.id)}|${escapeHtml(section.id)}" ${list.id === sourceList.id && section.id === item.sectionId ? "selected" : ""}>${escapeHtml(list.title)} — ${escapeHtml(section.title)}</option>`);
      });
    });
    openModal({
      title: "Move or copy item",
      body: `
        <div class="form-grid">
          <label><span class="field-label">Action</span>
            <select class="select-input family-field" name="mode">
              <option value="move">Move item</option>
              <option value="copy">Copy item</option>
            </select>
          </label>
          <label><span class="field-label">Destination</span>
            <select class="select-input family-field" name="destination">${destinations.join("")}</select>
          </label>
        </div>`,
      submitLabel: "Apply",
      onSubmit: (formData) => {
        const mode = String(formData.get("mode") || "move");
        const [targetListId, rawSectionId] = String(formData.get("destination") || "").split("|");
        const targetList = getList(targetListId);
        if (!targetList) return;
        const targetSectionId = rawSectionId || null;
        if (mode === "move" && sourceList.id === targetList.id && item.sectionId === targetSectionId) return;
        mutate(mode === "copy" ? "Item copied" : "Item moved", () => {
          const targetSiblings = targetList.items.filter((entry) => entry.sectionId === targetSectionId);
          if (mode === "copy") {
            const now = Date.now();
            targetList.items.push({ ...clone(item), id: uid("item"), sectionId: targetSectionId, order: targetSiblings.length, createdAt: now, updatedAt: now });
          } else {
            sourceList.items = sourceList.items.filter((entry) => entry.id !== item.id);
            item.sectionId = targetSectionId;
            item.order = targetSiblings.length;
            item.updatedAt = Date.now();
            targetList.items.push(item);
            normalizeOrders(sourceList);
          }
          normalizeOrders(targetList);
          touchList(sourceList);
          touchList(targetList);
        }, mode === "copy" ? null : "Item moved — Undo");
      }
    });
  }

  function mainMenu() {
    openActions(APP_NAME, [
      { label: "Export backup", action: "export-backup" },
      { label: "Import backup", action: "import-backup" },
      { label: "Help", action: "help" },
      { label: "About Quiet Checklists", action: "about" },
      { label: "License — Unlicense", action: "license" }
    ]);
  }

  function listMenu(list) {
    const hasCompleted = list.items.some((item) => item.completed);
    const hasItems = list.items.length > 0;
    openActions(list.title, [
      { label: "Add section", action: "add-section", listId: list.id },
      { label: ui.listToolsOpen ? "Hide search and display options" : "Search and display options", action: "toggle-list-tools", listId: list.id },
      { label: "Edit checklist", action: "edit-list", listId: list.id },
      { label: "Duplicate checklist", action: "duplicate-list", listId: list.id },
      { label: "Reset all items", action: "reset-list", listId: list.id, disabled: !hasItems },
      { label: "Clear completed items", action: "clear-completed", listId: list.id, disabled: !hasCompleted },
      { label: "Export checklist as text", action: "export-list-text", listId: list.id },
      { label: list.archived ? "Restore checklist" : "Archive checklist", action: "toggle-archive", listId: list.id },
      { label: "Delete checklist", action: "delete-list", listId: list.id, danger: true }
    ]);
  }

  function cardMenu(list) {
    const peers = state.checklists.filter((entry) => entry.archived === list.archived && entry.pinned === list.pinned).sort((a, b) => a.order - b.order);
    const index = peers.findIndex((entry) => entry.id === list.id);
    openActions(list.title, [
      { label: "Open checklist", action: "open-list", listId: list.id },
      { label: "Edit checklist", action: "edit-list", listId: list.id },
      { label: "Duplicate checklist", action: "duplicate-list", listId: list.id },
      { label: "Move up", action: "move-list-up", listId: list.id, disabled: index <= 0 },
      { label: "Move down", action: "move-list-down", listId: list.id, disabled: index < 0 || index >= peers.length - 1 },
      { label: list.archived ? "Restore checklist" : "Archive checklist", action: "toggle-archive", listId: list.id },
      { label: "Delete checklist", action: "delete-list", listId: list.id, danger: true }
    ]);
  }

  function sectionMenu(list, section) {
    const sections = list.sections.slice().sort((a, b) => a.order - b.order);
    const index = sections.findIndex((entry) => entry.id === section.id);
    openActions(section.title, [
      { label: "Edit section", action: "edit-section", sectionId: section.id },
      { label: "Move up", action: "move-section-up", sectionId: section.id, disabled: index <= 0 },
      { label: "Move down", action: "move-section-down", sectionId: section.id, disabled: index < 0 || index >= sections.length - 1 },
      { label: "Delete section", action: "delete-section", sectionId: section.id, danger: true }
    ]);
  }

  function itemMenu(list, item) {
    const siblings = list.items.filter((entry) => entry.sectionId === item.sectionId).sort((a, b) => a.order - b.order);
    const index = siblings.findIndex((entry) => entry.id === item.id);
    openActions(item.title, [
      { label: "Edit item", action: "edit-item", itemId: item.id },
      { label: "Duplicate item", action: "duplicate-item", itemId: item.id },
      { label: "Move or copy to another place", action: "move-copy-item", itemId: item.id },
      { label: "Move up", action: "move-item-up", itemId: item.id, disabled: list.sortMode !== "manual" || index <= 0 },
      { label: "Move down", action: "move-item-down", itemId: item.id, disabled: list.sortMode !== "manual" || index < 0 || index >= siblings.length - 1 },
      { label: "Delete item", action: "delete-item", itemId: item.id, danger: true }
    ]);
  }

  function helpModal() {
    openModal({
      title: "Quiet Checklists Help",
      body: `<div class="help-copy">
        <h3>Checklists</h3>
        <p>Use <strong>New checklist</strong> on the front screen to create a named checklist. Open <strong>Edit checklist</strong> to rename it, add a description, pin it, or change its sharing setting. The checklist menu also provides sections, display options, duplicate, reset, archive, export and delete.</p>

        <h3>Adding items</h3>
        <p><strong>Add items</strong> accepts several lines at once; every non-empty line becomes an item. <strong>Add one item with details</strong> also lets you set details, priority, due date and section.</p>

        <h3>Items and details</h3>
        <p>Tap the checkbox to complete or reopen an item. Tap the item text to show or hide its details. The item menu can edit, duplicate, move, copy or delete the item.</p>

        <h3>Sections</h3>
        <p>Sections divide a checklist into named groups. Items can be moved or copied between sections and between checklists. Deleting a section keeps its items and moves them outside the section.</p>

        <h3>Manual reordering</h3>
        <p>For items, set sorting to <strong>Manual</strong>, then long-press the centre of an item until it lifts. Slide it up or down and release it in the new position. Items can also be dragged between sections.</p>
        <p>On the front screen, long-press a checklist card to move it. Pinned checklists always remain above unpinned checklists and can only be reordered among other pinned checklists.</p>

        <h3>Search and display</h3>
        <p>Open <strong>Search and display options</strong> from a checklist menu. You can search the current checklist, change sorting, choose which items are shown, place completed items in different positions, select comfortable or compact spacing, and choose whether new items are added at the top or bottom.</p>

        <h3>Personal checklists</h3>
        <p>Personal checklists remain only on the device where they were created. They are not sent through WebXDC updates and do not synchronize to other devices.</p>

        <h3>Sharing between your own devices</h3>
        <p>Place Quiet Checklists in a private personal space provided by your WebXDC host. Depending on the host, this may be called <strong>Saved Messages</strong>, <strong>Notes to Self</strong>, a self-chat, or something similar. Turn sharing on for the checklist, then open the same WebXDC instance on each linked device.</p>
        <p>If the host supports private conversations or groups containing only yourself, those can also be used as personal spaces. Sharing still has to be enabled because WebXDC updates are what carry changes between devices.</p>

        <h3>Sharing with other people</h3>
        <p>When the WebXDC instance is in a conversation, group or other shared space containing other people, enabling sharing makes the checklist and its future changes available to <strong>all participants in that space</strong>. It cannot privately send the checklist only to your own devices while hiding it from the other participants.</p>
        <p>To stop future synchronization on the current device, open <strong>Edit checklist</strong> and clear the sharing checkbox. The checklist becomes a private local copy. Information already sent remains available to the shared WebXDC instance and other participants.</p>

        <h3>Local display preferences</h3>
        <p>Search text, sorting, completed-item display, compact or comfortable view, pinning and front-screen list order remain local. Different devices can display the same shared checklist differently.</p>

        <h3>Reset, archive and delete</h3>
        <p><strong>Reset all items</strong> marks every item incomplete while keeping the checklist. <strong>Clear completed items</strong> deletes completed items. Archive moves a checklist under the Archived tab. Deleting a shared checklist removes it for everyone using that shared WebXDC instance.</p>

        <h3>Undo</h3>
        <p>After many destructive, completion or reordering actions, an Undo message appears near the bottom of the screen for a few seconds.</p>

        <h3>Backups and exports</h3>
        <p><strong>Export backup</strong> creates a JSON backup of the whole app, including personal lists. Your WebXDC host may ask where to save or send it, so check the destination before continuing.</p>
        <p>Imported checklists are restored as <strong>personal</strong> so a backup is never accidentally shared. <strong>After restoring, any imported checklist you want to sync again must be shared again:</strong> open the checklist, choose <strong>Edit checklist</strong>, and turn on <strong>Share this checklist with this chat</strong>. Repeat this for each restored checklist you want synchronized. Shared checklists already present in the current WebXDC instance are left in place.</p>
        <p><strong>Export checklist as text</strong> creates a readable text copy in the same order currently shown in the checklist.</p>

        <h3>WebXDC scope</h3>
        <p>A shared checklist belongs to that specific WebXDC instance and its host context. It is not an account-wide cloud list.</p>

        <h3>Project and support</h3>
        <p>Source code, bug reports and suggestions are available at <a href="https://github.com/MapleDiss/quiet-checklists">github.com/MapleDiss/quiet-checklists</a>. Do not include private or sensitive information in a public issue.</p>
      </div>`,
      hideSubmit: true,
      closeLabel: "Close"
    });
  }

  function aboutModal() {
    openModal({
      title: `About ${APP_NAME}`,
      body: `<div class="about-copy">
        <p><strong>Version ${APP_VERSION}</strong></p>
        <p>Quiet Checklists is a compact personal and shared checklist manager for WebXDC.</p>

        <h3>The Quiet Series</h3>
        <p>Quiet Checklists is part of the <strong>Quiet series</strong> of small, focused apps created by <strong>MapleDiss</strong>.</p>
        <p>Quiet apps are designed to reduce dependence on privacy-invasive and attention-hijacking software. They aim to be private, calm, efficient and useful without unnecessary accounts or distractions.</p>
        <p><strong>The goal is simple: help the user do something useful, then get out of the way.</strong></p>

        <p>Quiet Checklists is released into the public domain under the <strong>Unlicense</strong>.</p>
        <p><a href="https://github.com/MapleDiss/quiet-checklists">Source code and project page</a></p>
      </div>`,
      hideSubmit: true,
      closeLabel: "Close"
    });
  }

  function licenseModal() {
    const text = `This is free and unencumbered software released into the public domain.

Anyone is free to copy, modify, publish, use, compile, sell, or distribute this software, either in source code form or as a compiled binary, for any purpose, commercial or non-commercial, and by any means.

In jurisdictions that recognize copyright laws, the author or authors of this software dedicate any and all copyright interest in the software to the public domain. We make this dedication for the benefit of the public at large and to the detriment of our heirs and successors. We intend this dedication to be an overt act of relinquishment in perpetuity of all present and future rights to this software under copyright law.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

For more information, please refer to <https://unlicense.org>`;
    openModal({
      title: "License — Unlicense",
      body: `<pre class="license-text">${escapeHtml(text)}</pre>`,
      hideSubmit: true,
      closeLabel: "Close"
    });
  }

  function buildBackup() {
    return JSON.stringify({
      format: "quiet-checklists-backup",
      schema: SCHEMA_VERSION,
      appVersion: APP_VERSION,
      exportedAt: new Date().toISOString(),
      state: clone(state)
    }, null, 2);
  }

  function safeFilePart(value) {
    return String(value || "checklist").trim().replace(/[^a-z0-9]+/gi, "_").replace(/^_+|_+$/g, "").slice(0, 70) || "checklist";
  }

  async function sendTextFile(name, plainText, text) {
    if (window.webxdc && typeof window.webxdc.sendToChat === "function") {
      try {
        await window.webxdc.sendToChat({ file: { name, plainText }, text });
        return;
      } catch (_) {}
    }
    const blob = new Blob([plainText], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = name;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function exportBackup() {
    const date = new Date().toISOString().slice(0, 10);
    sendTextFile(`Quiet_Checklists_Backup_${date}.json`, buildBackup(), "Quiet Checklists backup").catch(() => showMessage("Backup export failed"));
  }

  function checklistAsText(list) {
    const lines = [list.title];
    if (list.description) lines.push("", list.description);
    const groups = [{ id: null, title: "" }, ...list.sections.slice().sort((a, b) => a.order - b.order)];
    const exportList = { ...list, showMode: "all" };

    const appendItems = (items) => {
      items.forEach((item) => {
        const extras = [];
        if (item.priority !== "none") extras.push(`${capitalize(item.priority)} priority`);
        if (item.dueDate) extras.push(`Due ${item.dueDate}`);
        lines.push(`${item.completed ? "[x]" : "[ ]"} ${item.title}${extras.length ? ` (${extras.join(", ")})` : ""}`);
        if (item.details) item.details.split("\n").forEach((line) => lines.push(`    ${line}`));
      });
    };

    const appendGroups = (completed = null) => {
      groups.forEach((group) => {
        let items = list.items.filter((item) => item.sectionId === group.id && (completed === null || item.completed === completed));
        items = sortedItems(exportList, items);
        if (!items.length) return;
        lines.push("");
        if (group.title) lines.push(group.title.toUpperCase());
        appendItems(items);
      });
    };

    if (list.completedMode === "separate") {
      appendGroups(false);
      if (list.items.some((item) => item.completed)) {
        lines.push("", "COMPLETED");
        appendGroups(true);
      }
    } else {
      appendGroups();
    }
    return `${lines.join("\n").trim()}\n`;
  }

  function exportListText(list) {
    sendTextFile(`${safeFilePart(list.title)}.txt`, checklistAsText(list), `Checklist: ${list.title}`).catch(() => showMessage("Checklist export failed"));
  }

  function readFileText(file) {
    if (file && typeof file.text === "function") return file.text();
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ""));
      reader.onerror = () => reject(reader.error || new Error("Could not read file"));
      reader.readAsText(file);
    });
  }

  async function chooseImport() {
    try {
      let files = [];
      if (window.webxdc && typeof window.webxdc.importFiles === "function") {
        files = await window.webxdc.importFiles({ extensions: [".json"], mimeTypes: ["application/json"], multiple: false });
      } else {
        files = await new Promise((resolve) => {
          fileFallback.value = "";
          fileFallback.onchange = () => resolve(Array.from(fileFallback.files || []));
          fileFallback.click();
        });
      }
      if (!files.length) return;
      const text = await readFileText(files[0]);
      importBackupText(text);
    } catch (error) {
      if (error && !/cancel/i.test(String(error.message || error))) showMessage("Could not read that backup");
    }
  }

  function importBackupText(text) {
    let parsed;
    try { parsed = JSON.parse(text); }
    catch (_) { showMessage("That file is not valid JSON"); return; }
    if (!parsed || parsed.format !== "quiet-checklists-backup" || !parsed.state) {
      showMessage("That is not a Quiet Checklists backup");
      return;
    }
    const imported = normalizeState(parsed.state);
    openModal({
      title: "Import backup",
      body: `<div class="about-copy">
          <p>This backup contains <strong>${imported.checklists.length}</strong> checklist${imported.checklists.length === 1 ? "" : "s"}.</p>
          <p>Imported checklists are restored as <strong>personal</strong> so they are not accidentally shared.</p>
          <p><strong>To sync a restored checklist again:</strong> open it after the import, choose <strong>Edit checklist</strong>, and turn on <strong>Share this checklist with this chat</strong>. Repeat this for each restored checklist you want synchronized.</p>
          <p>Shared checklists already present in this WebXDC instance are left in place.</p>
        </div>
        <div class="form-grid">
          <label class="checkbox-field"><input type="radio" name="mode" value="merge" checked> Merge with personal checklists</label>
          <label class="checkbox-field"><input type="radio" name="mode" value="replace"> Replace personal checklists</label>
        </div>`,
      submitLabel: "Import",
      onSubmit: (formData) => {
        const mode = String(formData.get("mode") || "merge");
        const snapshot = clone(state);
        const sharedLists = state.checklists.filter(isShared);
        const sharedIds = new Set(sharedLists.map((list) => list.id));
        const incoming = imported.checklists.map((list) => {
          const copy = normalizeChecklist({ ...clone(list), scope: "personal" });
          if (sharedIds.has(copy.id)) copy.id = uid("list");
          return copy;
        });
        if (mode === "replace") {
          state.checklists = [...sharedLists, ...incoming];
        } else {
          const personal = new Map(state.checklists.filter((list) => !isShared(list)).map((list) => [list.id, list]));
          incoming.forEach((list) => {
            const existing = personal.get(list.id);
            if (!existing || list.updatedAt > existing.updatedAt) personal.set(list.id, list);
          });
          state.checklists = [...sharedLists, ...personal.values()];
        }
        commit("Backup imported", snapshot, "Imported lists are personal — share them again to sync");
      }
    });
  }

  function handleClick(event) {
    if (Date.now() < suppressItemClickUntil) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    const target = event.target.closest("[data-action]");
    if (!target) return;
    const action = target.dataset.action;
    const listId = target.dataset.listId || ui.currentListId;
    const itemId = target.dataset.itemId;
    const sectionId = target.dataset.sectionId;
    const list = getList(listId);
    if (action !== "close-actions") closeActions();

    switch (action) {
      case "close-modal": closeModal(); break;
      case "close-actions": closeActions(); break;
      case "main-menu": mainMenu(); break;
      case "help": helpModal(); break;
      case "about": aboutModal(); break;
      case "license": licenseModal(); break;
      case "toggle-home-search":
        if (ui.homeSearchOpen) {
          ui.homeSearchOpen = false;
          ui.homeSearch = "";
          renderHome();
        } else {
          ui.homeSearchOpen = true;
          renderHome();
          requestAnimationFrame(() => {
            const field = app.querySelector('[data-input="home-search"]');
            if (field) field.focus();
          });
        }
        break;
      case "home-tab": ui.homeTab = target.dataset.tab || "active"; render(); break;
      case "new-list": checklistForm(); break;
      case "open-list": if (list) navigateToList(list.id); break;
      case "back-home": history.back(); break;
      case "card-menu": if (list) cardMenu(list); break;
      case "list-menu": if (list) listMenu(list); break;
      case "edit-list": if (list) checklistForm(list); break;
      case "duplicate-list":
        if (list) duplicateChecklist(list);
        break;
      case "move-list-up": if (list) moveChecklist(list, -1); break;
      case "move-list-down": if (list) moveChecklist(list, 1); break;
      case "toggle-archive":
        if (list) mutate(list.archived ? "Checklist restored" : "Checklist archived", () => { list.archived = !list.archived; list.pinned = false; touchList(list); }, list.archived ? "Restore undone" : "Archive undone");
        if (list && ui.view === "list") navigateHome(true);
        break;
      case "delete-list":
        if (list) confirmModal("Delete checklist", isShared(list) ? `Delete “${list.title}” for everyone using this WebXDC in the chat?` : `Delete “${list.title}” and all of its items?`, "Delete", () => {
          mutate("Checklist deleted", () => { state.checklists = state.checklists.filter((entry) => entry.id !== list.id); }, "Checklist deleted — Undo");
          if (ui.view === "list") navigateHome(true);
        });
        break;
      case "reset-list":
        if (list) confirmModal("Reset checklist", "Mark every item incomplete while keeping the checklist, sections and details?", "Reset", () => {
          mutate("Checklist reset", () => {
            list.items.forEach((item) => { item.completed = false; item.completedAt = null; item.updatedAt = Date.now(); });
            touchList(list);
          }, "Checklist reset — Undo");
        });
        break;
      case "clear-completed":
        if (list) confirmModal("Clear completed items", "Delete every completed item from this checklist?", "Clear completed", () => {
          mutate("Completed items cleared", () => { list.items = list.items.filter((item) => !item.completed); normalizeOrders(list); touchList(list); }, "Completed items cleared — Undo");
        });
        break;
      case "export-backup": confirmModal("Export backup", "A backup contains all personal and shared checklists stored in this app. Your WebXDC host may ask where to save or send it. Check the destination before continuing.", "Continue", exportBackup, false); break;
      case "import-backup": chooseImport(); break;
      case "export-list-text": if (list) exportListText(list); break;
      case "toggle-list-tools":
        ui.listToolsOpen = !ui.listToolsOpen;
        render();
        break;
      case "add-items": if (list) bulkItemForm(list); break;
      case "add-detailed-item":
        closeModal();
        if (list) itemForm(list);
        break;
      case "add-item": if (list) itemForm(list); break;
      case "add-section": if (list) sectionForm(list); break;
      case "section-menu": {
        const section = getSection(list, sectionId);
        if (section) sectionMenu(list, section);
        break;
      }
      case "edit-section": {
        const section = getSection(list, sectionId);
        if (section) sectionForm(list, section);
        break;
      }
      case "move-section-up": {
        const section = getSection(list, sectionId);
        if (section) moveSection(list, section, -1);
        break;
      }
      case "move-section-down": {
        const section = getSection(list, sectionId);
        if (section) moveSection(list, section, 1);
        break;
      }
      case "delete-section": {
        const section = getSection(list, sectionId);
        if (section) confirmModal("Delete section", `Delete “${section.title}”? Its items will be kept and moved outside the section.`, "Delete section", () => {
          mutate("Section deleted", () => {
            list.items.forEach((item) => { if (item.sectionId === section.id) item.sectionId = null; });
            list.sections = list.sections.filter((entry) => entry.id !== section.id);
            normalizeOrders(list);
            touchList(list);
          }, "Section deleted — Undo");
        });
        break;
      }
      case "item-menu": {
        const item = getItem(list, itemId);
        if (item) itemMenu(list, item);
        break;
      }
      case "edit-item": {
        const item = getItem(list, itemId);
        if (item) itemForm(list, item);
        break;
      }
      case "duplicate-item": {
        const item = getItem(list, itemId);
        if (item) mutate("Item duplicated", () => {
          const now = Date.now();
          list.items.filter((entry) => entry.sectionId === item.sectionId && entry.order > item.order).forEach((entry) => { entry.order += 1; });
          list.items.push({ ...clone(item), id: uid("item"), title: boundedTitle(`${item.title} — Copy`, LIMITS.itemTitle, "Untitled item"), completed: false, completedAt: null, order: item.order + 1, createdAt: now, updatedAt: now });
          normalizeOrders(list);
          touchList(list);
        });
        break;
      }
      case "move-copy-item": {
        const item = getItem(list, itemId);
        if (item) moveCopyItemForm(list, item);
        break;
      }
      case "move-item-up": {
        const item = getItem(list, itemId);
        if (item) moveItem(list, item, -1);
        break;
      }
      case "move-item-down": {
        const item = getItem(list, itemId);
        if (item) moveItem(list, item, 1);
        break;
      }
      case "delete-item": {
        const item = getItem(list, itemId);
        if (item) confirmModal("Delete item", `Delete “${item.title}”?`, "Delete", () => {
          mutate("Item deleted", () => { list.items = list.items.filter((entry) => entry.id !== item.id); normalizeOrders(list); touchList(list); }, "Item deleted — Undo");
        });
        break;
      }
      case "toggle-details":
        if (ui.expandedItems.has(itemId)) ui.expandedItems.delete(itemId); else ui.expandedItems.add(itemId);
        render();
        break;
      default: break;
    }
  }

  function handleChange(event) {
    const target = event.target;
    const change = target.dataset.change;
    const list = getList(ui.currentListId);
    if (!change || !list) return;
    if (change === "toggle-item") {
      const item = getItem(list, target.dataset.itemId);
      if (!item) return;
      mutate(item.completed ? "Item marked incomplete" : "Item completed", () => {
        item.completed = target.checked;
        item.completedAt = target.checked ? Date.now() : null;
        item.updatedAt = Date.now();
        touchList(list);
      }, target.checked ? "Item completed — Undo" : "Item reopened — Undo");
    } else if (change === "list-setting") {
      const setting = target.dataset.setting;
      const allowed = {
        sortMode: ["manual", "priority", "added", "due", "alpha"],
        showMode: ["all", "open", "completed"],
        completedMode: ["bottom", "inplace", "separate"],
        viewMode: ["comfortable", "compact"],
        addPosition: ["top", "bottom"]
      };
      if (!allowed[setting] || !allowed[setting].includes(target.value)) return;
      list[setting] = target.value;
      touchList(list);
      commit("Checklist view changed");
    }
  }

  function handleInput(event) {
    const input = event.target.dataset.input;
    if (input === "home-search") {
      ui.homeSearch = event.target.value;
      renderHome();
      const field = app.querySelector('[data-input="home-search"]');
      if (field) { field.focus(); field.setSelectionRange(field.value.length, field.value.length); }
    } else if (input === "list-search") {
      ui.listSearch = event.target.value;
      const list = getList(ui.currentListId);
      if (list) renderChecklist(list);
      const field = app.querySelector('[data-input="list-search"]');
      if (field) { field.focus(); field.setSelectionRange(field.value.length, field.value.length); }
    }
  }

  app.addEventListener("touchstart", handleItemTouchStart, { passive: true });
  app.addEventListener("touchstart", handleChecklistTouchStart, { passive: true });
  window.addEventListener("touchmove", handleItemTouchMove, { passive: false });
  window.addEventListener("touchmove", handleChecklistTouchMove, { passive: false });
  window.addEventListener("touchend", handleItemTouchEnd, { passive: false });
  window.addEventListener("touchend", handleChecklistTouchEnd, { passive: false });
  window.addEventListener("touchcancel", handleItemTouchCancel);
  window.addEventListener("touchcancel", handleChecklistTouchCancel);
  app.addEventListener("pointerdown", handleItemPointerDown);
  app.addEventListener("pointerdown", handleChecklistPointerDown);
  window.addEventListener("pointermove", handleItemPointerMove, { passive: false });
  window.addEventListener("pointermove", handleChecklistPointerMove, { passive: false });
  window.addEventListener("pointerup", handleItemPointerUp, { passive: false });
  window.addEventListener("pointerup", handleChecklistPointerUp, { passive: false });
  window.addEventListener("pointercancel", handleItemPointerCancel);
  window.addEventListener("pointercancel", handleChecklistPointerCancel);
  document.addEventListener("contextmenu", (event) => {
    if (pendingItemDrag || activeItemDrag || pendingChecklistDrag || activeChecklistDrag) event.preventDefault();
  }, true);

  app.addEventListener("click", handleClick);
  app.addEventListener("change", handleChange);
  app.addEventListener("input", handleInput);
  app.addEventListener("keydown", (event) => {
    if ((event.key === "Enter" || event.key === " ") && event.target.matches('[role="button"][data-action]')) {
      event.preventDefault();
      event.target.click();
    }
  });

  modal.addEventListener("submit", (event) => {
    event.preventDefault();
    if (!modalSubmit) return;
    const form = event.target;
    const result = modalSubmit(new FormData(form), form);
    if (result !== false) closeModal();
  });
  modal.addEventListener("click", handleClick);
  actionSheet.addEventListener("click", handleClick);
  modalBackdrop.addEventListener("click", (event) => { if (event.target === modalBackdrop) closeModal(); });
  actionBackdrop.addEventListener("click", (event) => { if (event.target === actionBackdrop) closeActions(); });
  snackbarUndo.addEventListener("click", undo);
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    if (!modalBackdrop.hidden) closeModal();
    else if (!actionBackdrop.hidden) closeActions();
  });

  history.replaceState({ view: "home" }, "");
  window.addEventListener("popstate", (event) => {
    const entry = event.state || { view: "home" };
    if (entry.view === "list" && getList(entry.id)) navigateToList(entry.id, false);
    else navigateHome(false);
  });

  render();
  if (window.webxdc && typeof window.webxdc.setUpdateListener === "function") {
    window.webxdc.setUpdateListener(receiveUpdate, Number(state.sync.lastSerial) || 0);
  }
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") flushOps();
  });
  flushOps();
})();
