// assets/app.js
(() => {
  "use strict";

  // ===== Config =====
  const WORKER_SRC = "./assets/pdf.worker.min.js";
  const PAUSE_EVERY_PAGES = 25;
  const UI_YIELD_MS = 15;

  // ===== PDF.js =====
  if (!window.pdfjsLib) {
    console.error("pdfjsLib not found. Ensure ./assets/pdf.min.js is present.");
    return;
  }
  pdfjsLib.GlobalWorkerOptions.workerSrc = WORKER_SRC;

  // ===== DOM =====
  const $ = (id) => document.getElementById(id);

  const chooseBtn = $("chooseBtn");
  const fileInput = $("fileInput");
  const fileHint = $("fileHint");

  const scaleEl = $("scale");
  const scaleValEl = $("scaleVal");

  const startBtn = $("startBtn");

  const progressBar = $("progressBar");
  const statusText = $("statusText");
  const counterText = $("counterText");

  const alerts = $("alerts");
  const queueBody = $("queueBody");
  const logEl = $("log");

  // ===== State =====
  /** @type {{id:string, file:File, base:string, status:'queued'|'loading'|'converting', progress:number}[]} */
  let batch = [];
  let running = false;
  let stopRequested = false;

  // ===== Helpers =====
  const pad3 = (n) => String(n).padStart(3, "0");

  const escapeHtml = (s) =>
    String(s).replace(/[&<>"']/g, (c) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;"
    }[c]));

  function safeBase(name) {
    const base = (name || "document").replace(/\.pdf$/i, "");
    return base.replace(/[^\w\-\. ]+/g, "_").trim() || "document";
  }

  function makeId() {
    return Math.random().toString(16).slice(2) + "-" + Date.now().toString(16);
  }

  function setStatus(msg) { statusText.textContent = msg; }
  function setCounter(msg) { counterText.textContent = msg || ""; }

  function setProgress(pct) {
    const v = Math.max(0, Math.min(100, pct));
    document.documentElement.style.setProperty("--app-progress", `${v}%`);
    progressBar.classList.add("app-progress");
    progressBar.textContent = v >= 12 ? `${Math.round(v)}%` : "";
  }

  function clearAlerts() { alerts.innerHTML = ""; }

  function alertBox(type, title, message) {
    const div = document.createElement("div");
    div.className = `alert alert-${type} d-flex align-items-start justify-content-between gap-3`;
    div.role = "alert";
    div.innerHTML = `
      <div>
        <div class="fw-semibold">${escapeHtml(title)}</div>
        <div>${escapeHtml(message)}</div>
      </div>
      <button type="button" class="btn btn-sm btn-outline-secondary">Dismiss</button>
    `;
    div.querySelector("button").addEventListener("click", () => div.remove());
    alerts.appendChild(div);
  }

  function logLine(msg) {
    const line = `[${new Date().toISOString().replace("T", " ").replace("Z", "")}] ${msg}`;
    logEl.textContent += (logEl.textContent ? "\n" : "") + line;
    logEl.scrollTop = logEl.scrollHeight;
  }

  async function yieldToUI(ms = UI_YIELD_MS) {
    await new Promise((r) => setTimeout(r, ms));
  }

  function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  function badgeClass(status) {
    switch (status) {
      case "queued": return "text-bg-secondary";
      case "loading": return "text-bg-info";
      case "converting": return "text-bg-primary";
      default: return "text-bg-light border";
    }
  }

  function renderBatch() {
    if (batch.length === 0) {
      queueBody.innerHTML = `<tr><td colspan="5" class="text-secondary">No files in batch.</td></tr>`;
      fileHint.textContent = "No files selected.";
      startBtn.disabled = !running; // enabled only after selecting files
      return;
    }

    fileHint.textContent = `${batch.length} file(s) in batch.`;
    startBtn.disabled = false;

    queueBody.innerHTML = "";
    batch.forEach((it, idx) => {
      const tr = document.createElement("tr");
      tr.className = "batch-row";
      tr.style.setProperty("--row-progress", `${Math.round(it.progress)}%`);

      const canRemove = !running && it.status === "queued";
      tr.innerHTML = `
        <td class="text-secondary">${idx + 1}</td>
        <td>
          <div class="fw-semibold">${escapeHtml(it.file.name)}</div>
          <div class="small text-secondary mono">${escapeHtml(it.base)}</div>
        </td>
        <td><span class="badge ${badgeClass(it.status)}">${escapeHtml(it.status)}</span></td>
        <td>
          <div class="progress"><div class="progress-bar"></div></div>
          <div class="small text-secondary mt-1">${Math.round(it.progress)}%</div>
        </td>
        <td class="text-end">
          ${
            canRemove
              ? `<button class="btn btn-sm btn-outline-danger" data-remove="${escapeHtml(it.id)}">Remove</button>`
              : `<span class="text-secondary small">—</span>`
          }
        </td>
      `;
      queueBody.appendChild(tr);
    });

    queueBody.querySelectorAll("button[data-remove]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = btn.getAttribute("data-remove");
        batch = batch.filter((b) => b.id !== id);
        renderBatch();
        setStatus(batch.length ? "Ready. Click Start to convert." : "Choose PDFs to begin.");
        if (batch.length === 0) startBtn.disabled = true;
      });
    });

    if (!running) startBtn.disabled = batch.length === 0;
  }

  function setItem(id, patch) {
    const i = batch.findIndex((b) => b.id === id);
    if (i === -1) return;
    batch[i] = { ...batch[i], ...patch };
    renderBatch();
  }

  function setRunningUI(isRunning) {
    running = isRunning;
    chooseBtn.disabled = isRunning;
    scaleEl.disabled = isRunning;

    startBtn.textContent = isRunning ? "STOP" : "Start";
    startBtn.classList.toggle("btn-danger", isRunning);
    startBtn.classList.toggle("btn-primary", !isRunning);

    startBtn.disabled = !isRunning && batch.length === 0;
    renderBatch();
  }

  // ===== Pause modal =====
  const pauseAsk = (() => {
    const backdrop = document.createElement("div");
    backdrop.className = "modalish-backdrop";
    backdrop.innerHTML = `
      <div class="modalish">
        <div class="modalish-header">
          <div class="fw-semibold">Continue downloads?</div>
          <div class="text-secondary small">Your browser may pause/block many downloads. Click Continue to proceed.</div>
        </div>
        <div class="modalish-body">
          <div id="pauseMsg" class="text-secondary"></div>
        </div>
        <div class="modalish-footer">
          <button id="pauseCancel" class="btn btn-outline-secondary">Stop</button>
          <button id="pauseContinue" class="btn btn-primary">Continue</button>
        </div>
      </div>
    `;
    document.body.appendChild(backdrop);

    const msgEl = backdrop.querySelector("#pauseMsg");
    const btnCancel = backdrop.querySelector("#pauseCancel");
    const btnContinue = backdrop.querySelector("#pauseContinue");

    let resolver = null;

    btnCancel.addEventListener("click", () => {
      if (resolver) resolver(false);
      resolver = null;
      backdrop.classList.remove("is-open");
    });
    btnContinue.addEventListener("click", () => {
      if (resolver) resolver(true);
      resolver = null;
      backdrop.classList.remove("is-open");
    });

    return async (message) => {
      msgEl.textContent = message;
      backdrop.classList.add("is-open");
      return await new Promise((resolve) => { resolver = resolve; });
    };
  })();

  // ===== File picker =====
  chooseBtn.addEventListener("click", () => fileInput.click());

  fileInput.addEventListener("change", () => {
    clearAlerts();

    const files = Array.from(fileInput.files || []);
    fileInput.value = "";

    const pdfs = files.filter(f =>
      f && (f.type === "application/pdf" || f.name.toLowerCase().endsWith(".pdf"))
    );

    if (pdfs.length === 0) {
      alertBox("warning", "No PDFs found", "Please choose PDF files.");
      return;
    }
    if (pdfs.length !== files.length) {
      alertBox("warning", "Some files were skipped", "Only PDF files are supported.");
    }

    // Replace the entire batch selection (simple)
    batch = pdfs.map((file) => ({
      id: makeId(),
      file,
      base: safeBase(file.name),
      status: "queued",
      progress: 0
    }));

    setStatus("Ready. Click Start to convert.");
    setCounter("");
    setProgress(0);
    renderBatch();
    startBtn.disabled = batch.length === 0;
  });

  scaleEl.addEventListener("input", () => { scaleValEl.textContent = scaleEl.value; });

  // ===== Start/Stop =====
  startBtn.addEventListener("click", async () => {
    if (!running) {
      if (batch.length === 0) return;
      await runBatch();
    } else {
      stopRequested = true;
      alertBox("warning", "Stopping…", "Stopping after the current page completes.");
    }
  });

  async function runBatch() {
    clearAlerts();
    stopRequested = false;

    setRunningUI(true);
    setStatus("Preparing…");
    setCounter("");
    setProgress(0);

    const scale = parseFloat(scaleEl.value);

    // Count total pages (dropping any unreadable PDFs immediately + log them)
    let totalPages = 0;
    for (const item of [...batch]) {
      if (stopRequested) break;
      setItem(item.id, { status: "loading", progress: 0 });

      try {
        const n = await numPages(item.file);
        totalPages += n;
        setItem(item.id, { status: "queued", progress: 0 });
      } catch (err) {
        logLine(`ERROR: ${item.file.name} (failed to read PDF) — ${err?.message || err}`);
        batch = batch.filter((b) => b.id !== item.id);
        renderBatch();
      }
    }

    if (stopRequested) {
      finishStopped("Stopped.");
      return;
    }

    if (batch.length === 0 || totalPages === 0) {
      setRunningUI(false);
      setStatus("Nothing to convert. Choose PDFs to begin.");
      setCounter("");
      setProgress(0);
      return;
    }

    let donePages = 0;
    setStatus("Converting…");
    setCounter(`0 / ${totalPages}`);
    setProgress(0);

    // Convert sequentially; on DONE or ERROR: write to log and remove from batch
    for (const item of [...batch]) {
      if (stopRequested) break;

      setItem(item.id, { status: "converting", progress: 0 });

      try {
        const result = await convertAllPages(item.file, item.base, scale, async (p, pageCount) => {
          donePages++;
          setCounter(`${donePages} / ${totalPages}`);
          setProgress((donePages / totalPages) * 100);
          setItem(item.id, { progress: (p / pageCount) * 100 });
          setStatus(`Converting: ${item.file.name} (page ${p}/${pageCount})`);

          if (donePages % PAUSE_EVERY_PAGES === 0 && donePages < totalPages) {
            const ok = await pauseAsk(`Completed ${donePages} / ${totalPages} pages. Continue?`);
            if (!ok) stopRequested = true;
          }

          await yieldToUI();
        });

        if (stopRequested) break;

        if (result.hadErrors) logLine(`ERROR: ${item.file.name} (some pages failed)`);
        else logLine(`DONE: ${item.file.name}`);

        // Remove from batch after done/error
        batch = batch.filter((b) => b.id !== item.id);
        renderBatch();
      } catch (err) {
        logLine(`ERROR: ${item.file.name} — ${err?.message || err}`);
        batch = batch.filter((b) => b.id !== item.id);
        renderBatch();
      }
    }

    if (stopRequested) {
      finishStopped(`Stopped. Completed ${donePages} / ${totalPages} pages.`);
      return;
    }

    alertBox("success", "Batch complete", `Converted ${donePages} page(s).`);
    // Clear every batch once done
    batch = [];
    renderBatch();

    setRunningUI(false);
    setStatus("Done. Choose PDFs to start a new batch.");
    setCounter("");
    setProgress(100);
  }

  function finishStopped(message) {
    alertBox("warning", "Stopped", message);
    setRunningUI(false);
    setStatus("Stopped. Choose PDFs to start a new batch.");
    // Clear every batch once done (also when stopped)
    batch = [];
    renderBatch();
    setCounter("");
  }

  // ===== PDF functions =====
  async function numPages(file) {
    const buf = await file.arrayBuffer();
    const task = pdfjsLib.getDocument({ data: buf, stopAtErrors: false });
    const doc = await task.promise;
    const n = doc.numPages;
    try { await doc.destroy(); } catch {}
    return n;
  }

  async function convertAllPages(file, base, scale, onPageDone) {
    const buf = await file.arrayBuffer();
    const task = pdfjsLib.getDocument({ data: buf, stopAtErrors: false });
    const doc = await task.promise;

    const pageCount = doc.numPages;
    let hadErrors = false;

    for (let p = 1; p <= pageCount; p++) {
      if (stopRequested) break;

      try {
        const blob = await renderPage(doc, p, scale);
        downloadBlob(blob, `${base}-page-${pad3(p)}.png`);
      } catch {
        hadErrors = true;
      }

      if (onPageDone) await onPageDone(p, pageCount);
    }

    try { await doc.destroy(); } catch {}
    return { hadErrors };
  }

  async function renderPage(doc, pageNum, scale) {
    const page = await doc.getPage(pageNum);
    const viewport = page.getViewport({ scale });

    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d", { alpha: false });

    canvas.width = Math.floor(viewport.width);
    canvas.height = Math.floor(viewport.height);

    const renderTask = page.render({ canvasContext: ctx, viewport });
    await renderTask.promise;

    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
    if (!blob) throw new Error("PNG export failed.");
    return blob;
  }

  // ===== Init =====
  scaleValEl.textContent = scaleEl.value;
  logEl.textContent = "";
  renderBatch();
  setProgress(0);
  setStatus("Choose PDFs to begin.");
  setCounter("");
  startBtn.disabled = true;
})();
