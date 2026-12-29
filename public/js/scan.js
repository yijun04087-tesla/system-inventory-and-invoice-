"use strict";
// Getting paper invoices in: photograph or choose many at once, sort the pages into invoices, and carry on
// working while they are saved and read in the background.
//
// Every invoice is saved with its pictures first and read afterwards. If the page is closed halfway, the
// invoice is already in "To review" and the reading can be started again there.

const scan = {
  drafts: [], // invoices still being put together: { kind, pages: [{ file, rotate, url, docId }] }
  jobs: [], // invoices handed over: { user, kind, pages, state, id, pct, message }
  kind: "invoice",
  saving: null,
  reading: null,
  autoOpen: false,
};
// saving -> waiting -> reading -> done. "failed" was not saved. "unread" is saved, but could not be read.
const scanBusy = (j) => ["saving", "waiting", "reading"].includes(j.state);
const scanJobFor = (id) => scan.jobs.find((j) => j.id === id && scanBusy(j));

async function uploadFile(blobOrFile, filename) {
  // apiCall, not api: files are also sent in the background, where no button should show a spinner.
  return apiCall("/documents", {
    method: "POST",
    raw: blobOrFile,
    headers: { "Content-Type": blobOrFile.type || "application/octet-stream", "X-Filename": encodeURIComponent(filename || blobOrFile.name || "upload") },
  });
}

// ---------- background work ----------

function scanChanged(job) {
  const busyJobs = scan.jobs.filter(scanBusy);
  const pill = $("#scan-pill");
  pill.hidden = !busyJobs.length;
  if (busyJobs.length) pill.textContent = `📄 ${busyJobs.some((j) => j.state === "saving") ? "Saving" : "Reading"} ${busyJobs.length} ${busyJobs.length === 1 ? "invoice" : "invoices"}…`;
  window.dispatchEvent(new CustomEvent("scan-change", { detail: job }));
}

function setJob(job, change) {
  Object.assign(job, change);
  scanChanged(job);
}

// Leaving is only a problem while pictures are not on the server yet.
window.addEventListener("beforeunload", (e) => {
  if (scan.drafts.length || scan.jobs.some((j) => ["saving", "failed"].includes(j.state))) e.preventDefault();
});

function queueDrafts() {
  const drafts = scan.drafts.splice(0);
  for (const d of drafts) scan.jobs.push({ ...d, user: state.user.username, state: "saving", pct: 0, id: null, message: "" });
  scan.autoOpen = scan.jobs.filter(scanBusy).length === 1;
  scanChanged();
  startScanWork();
}

// Two workers side by side: pictures are saved as fast as the connection allows, without waiting for the
// much slower reading.
function startScanWork() {
  const run = (key, stateName, step) => {
    if (scan[key]) return;
    scan[key] = (async () => {
      let job;
      while ((job = scan.jobs.find((j) => j.state === stateName))) await step(job);
    })().finally(() => (scan[key] = null));
  };
  run("saving", "saving", saveJob);
  run("reading", "waiting", readJob);
}

const sameUser = (job) => {
  if (state.user?.username !== job.user) throw new Error("Signed out before this was finished");
};

async function saveJob(job) {
  try {
    const seen = new Set();
    for (const [i, p] of job.pages.entries()) {
      sameUser(job);
      if (p.docId) continue; // already sent before a retry
      setJob(job, { message: job.pages.length > 1 ? `Saving page ${i + 1} of ${job.pages.length}` : "Saving" });
      // A smaller copy is stored; the text is read from the sharper original.
      const blob = isImage(p.file) ? (await prepareImage(p.file, { rotate: p.rotate })).blob : p.file;
      const name = (p.file.name || "photo.jpg").replace(/\.(png|webp|heic|heif)$/i, isImage(p.file) ? ".jpg" : "$&");
      const doc = await uploadFile(blob, name);
      p.docId = doc.id;
      doc.same_file_invoices?.forEach((n) => seen.add(n));
    }
    sameUser(job);
    const inv = await apiCall("/invoices", { method: "POST", body: { kind: job.kind, document_ids: job.pages.map((p) => p.docId) } });
    setJob(job, { id: inv.id, state: "waiting", message: "Saved. Waiting to be read", again: [...seen] });
    startScanWork();
  } catch (ex) {
    // A TypeError here is the browser's "Failed to fetch".
    setJob(job, { state: "failed", message: ex instanceof TypeError ? "No connection. Your photos are still here" : ex.message });
  }
}

async function readJob(job) {
  let unreadable = "";
  try {
    setJob(job, { state: "reading", message: "Reading", pct: 0 });
    const suppliers = await apiCall("/suppliers");
    const all = { lines: [], text: "", confs: [], others: [], source: null };
    const pages = job.pages.slice(0, MAX_PAGES);
    for (const [i, p] of pages.entries()) {
      sameUser(job);
      if (!isImage(p.file) && !isPdf(p.file)) {
        unreadable = "This photo format can't be read. Type the details in.";
        continue;
      }
      await ocrWorkerIfNeeded(p.file);
      try {
        const canvas = isImage(p.file) ? (await prepareImage(p.file, { rotate: p.rotate, maxSize: READ_SIZE })).canvas : null;
        const r = await readDocumentText(p.file, {
          canvas,
          onProgress: (m) => {
            if (m.status !== "recognizing text") return;
            // A page may be read more than once, so the bar only ever moves forward.
            const pct = Math.round(((i + m.progress) / pages.length) * 100);
            if (pct > job.pct) setJob(job, { pct });
          },
        });
        all.lines.push(...r.lines);
        all.text += r.text + "\n";
        all.confs.push(r.confidence);
        all.others.push(...(r.others || []));
        all.source = r.source;
      } catch (ex) {
        unreadable = "Part of this couldn't be read. Type the details in.";
        console.warn("Invoice reading failed", ex);
      }
    }
    const confidence = all.confs.length ? Math.round(all.confs.reduce((a, b) => a + b, 0) / all.confs.length) : null;
    const parsed = all.lines.length ? parseInvoiceText({ lines: all.lines, confidence, source: all.source }, suppliers) : { fields: {}, items: [] };
    fillMissingFields(parsed.fields, all.others, suppliers);
    const f = Object.fromEntries(Object.entries(parsed.fields).map(([k, v]) => [k, v.value]));
    let matches = [];
    if (parsed.items.length) {
      matches = await apiCall("/invoices/match-lines", { method: "POST", body: { supplier_id: f.supplier_id || null, descriptions: parsed.items.map((i) => i.description) } }).catch(() => []);
    }
    const matched = matches.some(Boolean);
    sameUser(job);
    const inv = await apiCall(`/invoices/${job.id}`, {
      method: "PUT",
      body: {
        // The server refuses this when someone has filled the invoice in by hand meanwhile.
        only_if_unread: true,
        supplier_id: f.supplier_id || null, supplier_name: f.supplier_name || null, invoice_no: f.invoice_no || null, po_ref: f.po_ref || null,
        invoice_date: f.invoice_date || null, accounting_date: f.invoice_date || null, due_date: f.due_date || null,
        subtotal: f.subtotal ?? null, tax: f.tax ?? null, discount: f.discount ?? null, total: f.total ?? null,
        receive_stock: job.kind === "invoice" && matched,
        ...(matched ? { category: "Ingredients" } : {}),
        lines: parsed.items.map((it, i) => ({ ...it, item_id: matches[i]?.item_id || null })),
        ocr_text: all.text || null, ocr_confidence: confidence,
        ocr_fields: { ...parsed.fields, _items: parsed.items.map((it, i) => ({ confidence: it.confidence, match: matches[i]?.how || null })), _source: all.source },
      },
    });
    const title = [inv.supplier_name, inv.total > 0 ? fmtMoney(inv.total) : ""].filter(Boolean).join(" · ");
    finishJob(job, { state: "done", pct: 100, title, message: unreadable || (title ? "" : "Saved, but nothing could be read. Type the details in.") });
  } catch (ex) {
    if (ex.status === 409) finishJob(job, { state: "done", pct: 100, message: ex.message });
    else finishJob(job, { state: "unread", message: `Saved, but not read yet: ${ex.message}` });
  }
}

// Loading the reader can fail on a bad connection. That is worth trying again, unlike a page that can't be read.
async function ocrWorkerIfNeeded(file) {
  if (isPdf(file)) await pdfLib();
  else await ocrWorker();
}

function finishJob(job, change) {
  setJob(job, change);
  job.pages.forEach((p) => p.url && URL.revokeObjectURL(p.url));
  if (change.state === "done") job.pages = job.pages.map(() => ({})); // the photos are on the server now
  if (scan.jobs.some(scanBusy)) return;
  const done = scan.jobs.filter((j) => j.state === "done" && !j.told);
  done.forEach((j) => (j.told = true));
  if (scan.autoOpen && done.length === 1 && !scan.drafts.length && location.hash === "#/invoices/new" && !$("#dialog").open) {
    scan.jobs = scan.jobs.filter((j) => j !== done[0]);
    return go(`#/invoices/${done[0].id}`);
  }
  if (done.length) toast(`${done.length} ${done.length === 1 ? "invoice is" : "invoices are"} ready to check`);
}

/** Reads saved invoices that were never read, e.g. because the phone was closed. Uses the stored pictures. */
async function readSaved(list) {
  scan.autoOpen = false;
  for (const v of list) {
    if (scan.jobs.some((j) => j.id === v.id && scanBusy(j))) continue;
    const old = scan.jobs.find((j) => j.id === v.id && j.state === "unread");
    if (old) {
      setJob(old, { state: "waiting", message: "Waiting to be read" });
      continue;
    }
    const inv = v.documents ? v : await apiCall(`/invoices/${v.id}`);
    const pages = [];
    for (const d of inv.documents) pages.push({ file: await apiCall(`/documents/${d.id}`, { blob: true }), rotate: 0, docId: d.id });
    scan.jobs.push({ user: state.user.username, kind: inv.kind, pages, state: "waiting", pct: 0, id: v.id, message: "Waiting to be read" });
    scanChanged();
    startScanWork();
  }
  startScanWork();
}

// ---------- the page ----------

async function loadUpload(main) {
  scan.jobs = scan.jobs.filter((j) => j.user === state.user.username);
  main.innerHTML = `<div class="page-head"><a href="#/invoices" class="btn ghost small">← Invoices</a><h1>Add paper invoices</h1></div>
    <div id="scan-start" class="card upload-card"><div class="drop" id="drop">
        <p><strong>Photograph your invoices one after another, or choose files.</strong><br><span class="muted">Photos or PDFs, as many as you like. You can leave this page while they are read.</span></p>
        <div class="row-btns">
          <label class="btn primary big">📷 Take photo<input type="file" accept="image/*" capture="environment" data-cam="page" hidden /></label>
          <label class="btn big">📁 Choose files<input type="file" accept="image/*,application/pdf" multiple data-files hidden /></label>
        </div>
        <p class="muted small-print">Tip: lay the paper flat, fill the frame, and avoid shadows.</p>
      </div></div>
    <div id="scan-drafts"></div>
    <div id="scan-bar" class="bulk-bar scan-bar" hidden></div>
    <div id="scan-jobs"></div>`;

  const { drafts } = scan;
  const badFile = (f) => !isImage(f) && !isPdf(f) && !/hei[cf]/.test(f.type);
  const toPages = (files) =>
    [...files].filter((f) => {
      if (badFile(f)) toast(`${f.name}: please use PDF, JPG or PNG`, true);
      else if (isPdf(f) && f.size > 10 * 1024 * 1024) toast(`${f.name} is too big (10 MB max)`, true);
      else return true;
      return false;
    }).map((file) => ({ file, rotate: 0, url: isImage(file) ? URL.createObjectURL(file) : null }));
  const newDraft = (pages) => drafts.push({ kind: scan.kind, pages });

  const thumb = (p, i, d, n) => `<div class="page-thumb" data-d="${d}" data-i="${i}">
      ${p.url ? `<img src="${p.url}" style="transform: rotate(${p.rotate}deg)" alt="Page ${i + 1}" />` : `<div class="pdf-icon">${isPdf(p.file) ? "PDF" : "Photo"}</div>`}
      <div class="thumb-name">${n > 1 ? `Page ${i + 1} · ` : ""}${esc(p.file.name)}</div>
      <div class="thumb-actions">
        ${p.url ? `<button class="btn small ghost" data-a="rot" title="Rotate" aria-label="Rotate page ${i + 1}">↻</button>` : ""}
        ${i ? `<button class="btn small ghost" data-a="up" title="Move earlier" aria-label="Move page ${i + 1} earlier">←</button>
          <button class="btn small ghost" data-a="split" title="This page starts another invoice">Split</button>` : ""}
        <button class="btn small ghost danger" data-a="del" title="Remove" aria-label="Remove page ${i + 1}">✕</button>
      </div></div>`;

  const renderDrafts = () => {
    $("#scan-start").hidden = drafts.length > 0;
    $("#scan-drafts").innerHTML =
      (drafts.length > 1 ? `<div class="scan-note"><span>Each file is its own invoice. Pages of the same invoice? Join them.</span><button class="btn small" data-a="joinall">Put all in one invoice</button></div>` : "") +
      drafts
        .map((d, i) => `<div class="card scan-draft" data-d="${i}">
          <div class="scan-head"><strong>${drafts.length > 1 ? `Invoice ${i + 1}` : "This invoice"}</strong><span class="muted">${d.pages.length} ${d.pages.length === 1 ? "page" : "pages"}</span><span class="spacer"></span>
            ${i ? `<button class="btn small ghost" data-a="join">Join to invoice ${i}</button>` : ""}
            <select data-kind aria-label="What is it?">${options(Object.entries(KIND_LABELS), d.kind)}</select></div>
          <div class="pages">${d.pages.map((p, n) => thumb(p, n, i, d.pages.length)).join("")}</div></div>`)
        .join("");
    const bar = $("#scan-bar");
    bar.hidden = !drafts.length;
    bar.innerHTML = !drafts.length ? "" : `
      <label class="btn">📷 Add page<input type="file" accept="image/*" capture="environment" data-cam="page" hidden /></label>
      <label class="btn">📷 Next invoice<input type="file" accept="image/*" capture="environment" data-cam="next" hidden /></label>
      <label class="btn ghost">📁 Files<input type="file" accept="image/*,application/pdf" multiple data-files hidden /></label>
      <span class="spacer"></span>
      <button class="btn primary" data-a="save">Save ${drafts.length === 1 ? "invoice" : `${drafts.length} invoices`}</button>`;
  };

  const JOB_TEXT = { saving: ["Saving", "warn"], waiting: ["Saved", "ok"], reading: ["Reading", "warn"], done: ["Ready to check", "ok"], failed: ["Not saved", "bad"], unread: ["Not read", "bad"] };
  const renderJobs = () => {
    const box = $("#scan-jobs");
    if (!scan.jobs.length) return (box.innerHTML = "");
    const busyNow = scan.jobs.some(scanBusy);
    const ready = scan.jobs.filter((j) => j.state === "done");
    box.innerHTML = `<div class="card section"><div class="page-head"><h2>Sent (${scan.jobs.length})</h2><span class="spacer"></span>
        ${ready.length ? `<a class="btn small primary" href="#/invoices/${ready[0].id}">Start checking →</a>` : ""}
        ${busyNow ? "" : `<button class="btn small ghost" data-a="clear">Clear list</button>`}</div>
      ${scan.jobs.some((j) => j.state === "saving") ? `<p class="muted small-print">Keep this app open until everything shows as saved.</p>` : ""}
      <ul class="bulk-list scan-jobs">${scan.jobs
        .map((j, i) => `<li><div class="bulk-row"><span class="grow">${j.id ? `<a href="#/invoices/${j.id}">${esc(j.title || KIND_LABELS[j.kind])} · #${j.id}</a>` : esc(KIND_LABELS[j.kind])}
          <span class="sub">${j.pages.length} ${j.pages.length === 1 ? "page" : "pages"}${j.message ? ` · ${esc(j.message)}` : ""}${j.state === "reading" && j.pct ? ` ${j.pct}%` : ""}</span>
          ${j.again?.length ? `<span class="sub warn">This file was already uploaded as #${j.again.join(", #")}</span>` : ""}</span>
          ${["failed", "unread"].includes(j.state) ? `<button class="btn small" data-a="retry" data-j="${i}">Try again</button>` : ""}
          ${j.state === "failed" ? `<button class="btn small ghost danger" data-a="drop" data-j="${i}">Remove</button>` : ""}
          <span>${badge(...JOB_TEXT[j.state])}</span></div></li>`)
        .join("")}</ul></div>`;
  };

  const onChange = () => {
    if (!$("#scan-jobs", main)) return window.removeEventListener("scan-change", onChange);
    renderJobs();
  };
  window.addEventListener("scan-change", onChange);

  // One set of listeners for the whole page, because its parts are drawn again and again.
  const root = document.createElement("div");
  root.append(...main.childNodes);
  main.append(root);
  root.addEventListener("change", (e) => {
    const t = e.target;
    if (t.matches("[data-kind]")) {
      scan.kind = drafts[Number(t.closest("[data-d]").dataset.d)].kind = t.value;
      return;
    }
    if (t.type !== "file") return;
    const pages = toPages(t.files);
    t.value = "";
    if (!pages.length) return;
    if (t.dataset.cam === "next") {
      // The invoice before is complete, so it is sent off while the next one is photographed.
      queueDrafts();
      newDraft(pages);
    } else if (t.dataset.cam && drafts.length) drafts[drafts.length - 1].pages.push(...pages);
    else if (t.dataset.cam) newDraft(pages);
    else pages.forEach((p) => newDraft([p]));
    renderDrafts();
  });
  root.addEventListener("click", (e) => {
    const b = e.target.closest("[data-a]");
    if (!b) return;
    const a = b.dataset.a;
    const d = Number(b.closest("[data-d]")?.dataset.d);
    const i = Number(b.closest("[data-i]")?.dataset.i);
    const pages = drafts[d]?.pages;
    if (a === "retry") {
      const j = scan.jobs[Number(b.dataset.j)];
      setJob(j, j.id ? { state: "waiting", message: "Waiting to be read" } : { state: "saving", message: "Saving" });
      return startScanWork();
    }
    if (a === "drop") {
      scan.jobs.splice(Number(b.dataset.j), 1);
      return scanChanged();
    }
    if (a === "clear") {
      scan.jobs = scan.jobs.filter((j) => j.state === "failed");
      return scanChanged();
    }
    if (a === "save") queueDrafts();
    if (a === "joinall") drafts.splice(0, drafts.length, { kind: drafts[0].kind, pages: drafts.flatMap((x) => x.pages) });
    if (a === "join") drafts[d - 1].pages.push(...drafts.splice(d, 1)[0].pages);
    if (a === "split") drafts.splice(d + 1, 0, { kind: drafts[d].kind, pages: pages.splice(i) });
    if (a === "rot") pages[i].rotate = (pages[i].rotate + 90) % 360;
    if (a === "up") [pages[i - 1], pages[i]] = [pages[i], pages[i - 1]];
    if (a === "del") {
      const [gone] = pages.splice(i, 1);
      if (gone.url) URL.revokeObjectURL(gone.url);
      if (!pages.length) drafts.splice(d, 1);
    }
    renderDrafts();
  });
  // Files can be dropped anywhere on the page.
  root.addEventListener("dragover", (e) => (e.preventDefault(), $("#drop").classList.add("over")));
  root.addEventListener("dragleave", () => $("#drop").classList.remove("over"));
  root.addEventListener("drop", (e) => {
    e.preventDefault();
    $("#drop").classList.remove("over");
    toPages(e.dataTransfer.files).forEach((p) => newDraft([p]));
    renderDrafts();
  });

  renderDrafts();
  renderJobs();
}
