/* Browser fallback. Webxdc hosts replace/provide this API at runtime. */
(() => {
  if (window.webxdc) return;
  const listeners = [];
  const updateKey = "quiet_checklists_browser_updates";

  function readUpdates() {
    try { return JSON.parse(localStorage.getItem(updateKey) || "[]"); }
    catch (_) { return []; }
  }

  function deliver(listener, startSerial) {
    const updates = readUpdates();
    updates.forEach((entry, index) => {
      const serial = index + 1;
      if (serial > startSerial) listener({ ...entry.update, serial });
    });
  }

  function saveFile(file) {
    let blob;
    if (file.blob instanceof Blob) blob = file.blob;
    else if (typeof file.plainText === "string") blob = new Blob([file.plainText], { type: "text/plain;charset=utf-8" });
    else if (typeof file.base64 === "string") {
      const binary = atob(file.base64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
      blob = new Blob([bytes]);
    } else blob = new Blob([""]);
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = file.name || "download.bin";
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  window.webxdc = {
    selfAddr: "browser@example.invalid",
    selfName: "Browser",
    sendUpdateInterval: 0,
    sendUpdateMaxSize: 128000,
    sendUpdate(update, description) {
      const updates = readUpdates();
      updates.push({ update, description, timestamp: Date.now() });
      localStorage.setItem(updateKey, JSON.stringify(updates));
      const serial = updates.length;
      listeners.forEach((listener) => listener({ ...update, serial }));
      return Promise.resolve();
    },
    setUpdateListener(listener, serial = 0) {
      listeners.push(listener);
      deliver(listener, serial);
    },
    sendToChat(message) {
      if (message && message.file) saveFile(message.file);
      return Promise.resolve();
    },
    importFiles(filter = {}) {
      return new Promise((resolve, reject) => {
        const input = document.createElement("input");
        input.type = "file";
        input.multiple = Boolean(filter.multiple);
        const accept = [...(filter.extensions || []), ...(filter.mimeTypes || [])].join(",");
        if (accept) input.accept = accept;
        input.addEventListener("change", () => resolve(Array.from(input.files || [])), { once: true });
        input.addEventListener("cancel", () => reject(new Error("Import cancelled")), { once: true });
        input.click();
      });
    }
  };
})();
