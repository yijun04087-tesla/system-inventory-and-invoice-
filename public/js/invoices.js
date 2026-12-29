"use strict";
// Invoices & expenses: list, review (adding paper invoices is in scan.js), approval, posting to stock and payments.

const INV_STATUS = {
  review: ["To review", "warn"],
  pending_approval: ["Awaiting approval", "warn"],
  posted: ["Posted", "ok"],
  rejected: ["Rejected", "bad"],
  void: ["Void", ""],
};
const PAY_STATUS = { unpaid: ["Unpaid", "warn"], partial: ["Part paid", "warn"], paid: ["Paid", "ok"] };
const KIND_LABELS = { invoice: "Supplier invoice", receipt: "Receipt (paid already)", bill: "Bill (rent, utilities…)", credit_note: "Credit note" };
const METHOD_LABELS = { cash: "Cash", bank_transfer: "Bank transfer", card: "Card", cheque: "Cheque", ewallet: "E-wallet", other: "Other" };
const invoiceStatusText = (s) => INV_STATUS[s]?.[0] || s;

function invoiceStatusBadges(v) {
  let html = badge(...INV_STATUS[v.status]);
  if (v.status === "posted" && v.payment_status) html += " " + badge(...PAY_STATUS[v.payment_status]);
  if (v.overdue) html += " " + badge("Overdue", "bad");
  return html;
}

registerView("invoices", {
  title: "Invoices & expenses",
  icon: "🧾",
  nav: true,
  order: 4,
  perm: "invoices.view",
  async load(main, [id, ids]) {
    if (id === "new") return loadUpload(main);
    if (id === "release" && can("payments.view")) return loadPaymentRelease(main, ids);
    if (id) return loadInvoiceReview(main, Number(id));
    return loadInvoiceList(main);
  },
});

const invList = { tab: "review", q: "" };

async function loadInvoiceList(main) {
  const tabs = [
    ["review", "To review", { status: "review" }],
    ["pending_approval", "Awaiting approval", { status: "pending_approval" }],
    ...(can("payments.view")
      ? [["unpaid", "Unpaid", { payment: "unpaid", status: "posted" }], ["overdue", "Overdue", { payment: "overdue", status: "posted" }]]
      : []),
    ["all", "All", {}],
  ];
  main.innerHTML = `<div class="page-head"><h1>Invoices & expenses</h1><span class="spacer"></span>
      ${can("invoices.edit") ? `<button class="btn" id="inv-manual">+ Enter without a file</button><a class="btn primary" href="#/invoices/new">📷 Add paper invoices</a>` : ""}</div>
    <div class="chips" id="inv-tabs">${tabs.map(([k, l]) => `<button class="chip ${invList.tab === k ? "active" : ""}" data-tab="${k}">${l}</button>`).join("")}</div>
    <div class="toolbar"><input type="search" id="inv-q" placeholder="Search supplier, invoice no, notes…" value="${esc(invList.q)}" />
      <label class="inline">From <input type="date" id="inv-from" /></label><label class="inline">To <input type="date" id="inv-to" /></label></div>
    <div id="inv-unread"></div><div id="inv-table"></div><div id="inv-bulk" class="bulk-bar" hidden></div>`;
  const load = async () => {
    const [, , filter] = tabs.find((t) => t[0] === invList.tab);
    const qs = new URLSearchParams({ ...filter, ...(invList.q ? { q: invList.q } : {}), ...($("#inv-from").value ? { from: $("#inv-from").value } : {}), ...($("#inv-to").value ? { to: $("#inv-to").value } : {}) });
    const rows = await api(`/invoices?${qs}`);
    const total = rows.filter((r) => r.status === "posted").reduce((s, r) => s + (r.kind === "credit_note" ? -r.balance : r.balance), 0);
    $("#inv-table").innerHTML =
      tableHtml(
        [...(rows.some(bulkAction) ? [["pick", "", "html"]] : []), ["link", "Invoice", "html"], ["supplier_name", "Supplier"], ["invoice_date", "Date", "date"], ["due_date", "Due", "date"], ["category", "Category"],
          ["status_html", "Status", "html"], ["total_txt", "Total", "html"], ...(can("payments.view") ? [["balance", "Balance", "money"]] : [])],
        rows.map((v) => ({
          ...v,
          pick: bulkAction(v) ? `<label class="pick"><input type="checkbox" data-pick="${v.id}" aria-label="Select ${esc(v.invoice_no || "#" + v.id)}" /></label>` : "",
          link: `<a href="#/invoices/${v.id}">${esc(v.invoice_no || (v.unread ? (scanJobFor(v.id) ? "Reading…" : "Not read yet") : "(no number)"))}</a><div class="sub">${esc(KIND_LABELS[v.kind])} · #${v.id}${v.files ? ` · 📎${v.files}` : ""}</div>`,
          status_html: invoiceStatusBadges(v),
          total_txt: `<span class="num-cell">${v.kind === "credit_note" ? "−" : ""}${fmtMoney(v.total)}</span>`,
          balance: v.status === "posted" ? v.balance : null,
        })),
        { empty: invList.tab === "review" ? "Nothing waiting for review." : "No invoices here." }
      ) + (["unpaid", "overdue"].includes(invList.tab) && rows.length ? `<p class="right"><strong>Outstanding: ${fmtMoney(total)}</strong></p>` : "");
    setupBulkBar(rows, load);
    const unread = rows.filter((v) => v.unread && !scanJobFor(v.id));
    $("#inv-unread").innerHTML = unread.length && can("invoices.edit")
      ? `<div class="scan-note"><span>${unread.length} saved ${unread.length === 1 ? "invoice has" : "invoices have"} not been read yet.</span><button class="btn small">Read ${unread.length === 1 ? "it" : "them"} now</button></div>` : "";
    $("#inv-unread button")?.addEventListener("click", (e) => busy(e.currentTarget, () => readSaved(unread)).then(() => $("#inv-unread")?.replaceChildren(), (ex) => toast(ex.message, true)));
  };
  // Show each invoice's details as soon as it has been read, unless rows are ticked.
  const onScan = (e) => {
    const box = $("#inv-table");
    if (!main.contains(box)) return window.removeEventListener("scan-change", onScan);
    if (["done", "waiting"].includes(e.detail?.state) && !$("[data-pick]:checked", box)) load().catch(() => {});
  };
  window.addEventListener("scan-change", onScan);
  $$("#inv-tabs .chip").forEach((b) =>
    b.addEventListener("click", () => {
      invList.tab = b.dataset.tab;
      $$("#inv-tabs .chip").forEach((x) => x.classList.toggle("active", x === b));
      load();
    })
  );
  let t;
  $("#inv-q").addEventListener("input", (e) => {
    invList.q = e.target.value;
    clearTimeout(t);
    t = setTimeout(load, 300);
  });
  $("#inv-from").addEventListener("change", load);
  $("#inv-to").addEventListener("change", load);
  $("#inv-manual")?.addEventListener("click", async () => {
    const inv = await api("/invoices", { method: "POST", body: { kind: "bill", invoice_date: today() } });
    go(`#/invoices/${inv.id}`);
  });
  await load();
}

// ---------- several invoices at once ----------

// What the tick box on an invoice is for: approving it, recording its payment, or nothing.
function bulkAction(v) {
  if (["review", "pending_approval"].includes(v.status)) return can("invoices.approve") ? "approve" : null;
  return v.status === "posted" && v.balance > 0 && can("payments.edit") ? "pay" : null;
}
// Approving deletes the photos and files of an invoice for good, so say so before it happens.
const filesDeletedText = (n) => `${n === 1 ? "The attached photo or file" : `The ${n} attached photos or files`} will be deleted for good. The details entered stay.`;
const invoiceName = (v) => `${v.supplier_name || "No supplier"} · ${v.invoice_no || "#" + v.id}`;
// Credit notes count the other way: they reduce what is owed.
const sumOwed = (rows, key) => rows.reduce((s, v) => s + (v.kind === "credit_note" ? -v[key] : v[key]), 0);

function setupBulkBar(rows, reload) {
  const bar = $("#inv-bulk");
  const picks = $$("#inv-table [data-pick]");
  bar.hidden = true;
  if (!picks.length) return;
  $("#inv-table th").innerHTML = `<label class="pick"><input type="checkbox" aria-label="Select all" /></label>`;
  const all = $("#inv-table th input");
  const refresh = () => {
    const ids = new Set(picks.filter((p) => p.checked).map((p) => Number(p.dataset.pick)));
    const chosen = rows.filter((v) => ids.has(v.id));
    const toApprove = chosen.filter((v) => bulkAction(v) === "approve");
    const toPay = chosen.filter((v) => bulkAction(v) === "pay");
    all.checked = chosen.length === picks.length;
    all.indeterminate = chosen.length > 0 && !all.checked;
    bar.hidden = !chosen.length;
    // What is still to pay on approved invoices, and the full total on ones not approved yet.
    const amount = sumOwed(toApprove, "total") + sumOwed(toPay, "balance");
    bar.innerHTML = `<strong>${chosen.length} selected · ${fmtMoney(amount)}</strong><button class="btn ghost small" data-b="clear">Clear</button><span class="spacer"></span>
      ${toApprove.length ? `<button class="btn primary" data-b="approve">Approve ${toApprove.length}</button>` : ""}
      ${toPay.length ? `<a class="btn" href="#/invoices/release/${toPay.map((v) => v.id).join(",")}">Payment release report</a>
      <button class="btn primary" data-b="pay">Mark ${toPay.length} paid</button>` : ""}`;
    $("[data-b=clear]", bar).addEventListener("click", () => {
      picks.forEach((p) => (p.checked = false));
      refresh();
    });
    $("[data-b=approve]", bar)?.addEventListener("click", (e) => bulkApproveDialog(toApprove, reload, e.currentTarget));
    $("[data-b=pay]", bar)?.addEventListener("click", () => bulkPayDialog(toPay, reload));
  };
  picks.forEach((p) => p.addEventListener("change", refresh));
  all.addEventListener("change", () => {
    picks.forEach((p) => (p.checked = all.checked));
    refresh();
  });
}

// ---------- payment release report (a page to print or save as PDF for the bank) ----------

// One payment per supplier, with the invoices it covers. Invoices typed without choosing a supplier are matched by name.
function groupByPayee(invoices, suppliers) {
  const key = (name) => (name || "").trim().toLowerCase();
  const payees = new Map();
  for (const v of invoices) {
    const supplier = suppliers.find((s) => s.id === v.supplier_id) || suppliers.find((s) => key(s.name) === key(v.supplier_name));
    const k = supplier ? `s${supplier.id}` : `n${key(v.supplier_name)}`;
    if (!payees.has(k)) payees.set(k, { supplier, name: supplier?.name || v.supplier_name || "No supplier", invoices: [] });
    payees.get(k).invoices.push(v);
  }
  return [...payees.values()]
    .map((p) => ({ ...p, amount: sumOwed(p.invoices, "balance") }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

async function loadPaymentRelease(main, idList) {
  const ids = [...new Set((idList || "").split(",").map(Number).filter(Boolean))];
  const found = [];
  const [suppliers] = await Promise.all([
    api("/suppliers"),
    (async () => {
      for (let i = 0; i < ids.length; i += 5) found.push(...(await Promise.all(ids.slice(i, i + 5).map((id) => api(`/invoices/${id}`)))));
    })(),
  ]);
  const due = found.filter((v) => v.status === "posted" && v.balance > 0);
  const back = `<a href="#/invoices" class="btn ghost small">← Invoices</a>`;
  if (!due.length) {
    main.innerHTML = `<div class="page-head">${back}<h1>Payment release</h1></div><p class="empty">Nothing left to pay on these invoices.</p>`;
    return;
  }
  const payees = groupByPayee(due, suppliers);
  // The bank can't pay a zero or negative amount, so suppliers whose credit covers everything are left out.
  const pay = payees.filter((p) => p.amount > 0.004);
  const covered = payees.filter((p) => p.amount <= 0.004);
  const total = pay.reduce((s, p) => s + p.amount, 0);
  const noBank = pay.filter((p) => !p.supplier?.bank_details);
  const notes = [
    found.length > due.length ? `${found.length - due.length} of the invoices you chose ${found.length - due.length === 1 ? "is" : "are"} already paid or not approved, so not included.` : "",
    ...covered.map((p) => `${p.name} is left out because credit notes cover the whole amount.`),
    noBank.length ? `No bank details saved for ${noBank.map((p) => p.name).join(", ")}. The report leaves a line to write them in.` : "",
  ].filter(Boolean);
  const invoiceLine = (v) => `<div class="rel-inv"><span>${v.kind === "credit_note" ? "Credit note " : ""}${esc(v.invoice_no || "#" + v.id)}<span class="muted"> · ${fmtDate(v.invoice_date)}${v.paid > 0 ? " · rest of part payment" : ""}</span></span><span class="num">${v.kind === "credit_note" ? "−" : ""}${fmtMoney(v.balance)}</span></div>`;
  main.innerHTML = `<div class="page-head no-print">${back}<h1>Payment release</h1><span class="spacer"></span>
      <button class="btn primary" data-print>Print / save PDF</button></div>
    ${notes.length ? `<div class="note no-print">${notes.map((n) => `<div>${esc(n)}</div>`).join("")}</div>` : ""}
    <div class="card release-doc">
      <div class="po-head"><div><h2>${esc((state.settings.legal_name ?? "Forsee Joy Sdn Bhd") || state.settings.company_name || "")}</h2>
          ${state.settings.company_address ? `<p class="muted">${esc(state.settings.company_address)}</p>` : ""}<p><strong>Payment release</strong></p></div>
        <div class="right">Date: <strong>${fmtDate(today())}</strong><br>Payments: <strong>${pay.length}</strong><br>Total: <strong>${fmtMoney(total)}</strong></div></div>
      <div class="table-wrap"><table><thead><tr><th>No.</th><th>Pay to</th><th>Invoices</th><th class="num">Amount</th></tr></thead>
        <tbody>${pay.map((p, i) => `<tr><td>${i + 1}</td>
          <td><strong>${esc(p.name)}</strong><div class="rel-bank">${p.supplier?.bank_details ? esc(p.supplier.bank_details) : `<span class="print-only">Bank and account no: ____________________</span>`}</div>
            ${p.supplier && can("suppliers.bank") ? `<button class="btn small no-print" data-bank="${p.supplier.id}">${p.supplier.bank_details ? "Change" : "Add"} bank details</button>` : p.supplier ? "" : `<div class="sub warn no-print">Not in your supplier list, check the name</div>`}</td>
          <td>${p.invoices.map(invoiceLine).join("")}</td><td class="num"><strong>${fmtMoney(p.amount)}</strong></td></tr>`).join("")}</tbody>
        <tfoot><tr><td></td><td><strong>Total</strong></td><td></td><td class="num"><strong>${fmtMoney(total)}</strong></td></tr></tfoot></table></div>
      <div class="rel-sign">${["Prepared by", "Approved by"].map((t) => `<div><span></span>${t}<br>Name:<br>Date:</div>`).join("")}</div>
    </div>
    <p class="hint no-print">This report doesn't mark anything as paid. After the bank has paid, go back, tick the invoices and use “Mark paid”.</p>`;
  $$("[data-bank]", main).forEach((b) =>
    b.addEventListener("click", () => {
      const s = suppliers.find((x) => x.id === Number(b.dataset.bank));
      openDialog({
        title: `Bank details for ${s.name}`,
        body: `<label>Bank, account number and account name <input name="bank_details" value="${esc(s.bank_details || "")}" placeholder="e.g. Maybank 5141 2345 6789, ABC Sdn Bhd" required /></label>
          <p class="hint">Saved on the supplier, so you only enter it once.</p>`,
        onSubmit: async (f) => {
          await api(`/suppliers/${s.id}`, { method: "PUT", body: { bank_details: f.bank_details.value } });
          toast("Bank details saved");
          await loadPaymentRelease(main, idList);
        },
      });
    })
  );
}

const bulkPayFields = () => `<div class="row"><label>Date paid <input type="date" name="paid_on" value="${today()}" required /></label>
    <label>Method <select name="method">${options(Object.entries(METHOD_LABELS), "bank_transfer")}</select></label></div>
  <label>Reference (optional, saved on each one) <input name="reference" placeholder="e.g. bank ref" /></label>`;
const bulkPayment = (f) => ({ paid_on: f.paid_on.value, method: f.method.value, reference: f.reference.value });

const payInFull = (v, payment) => api(`/invoices/${v.id}/payments`, { method: "POST", body: { ...payment, amount: v.balance } });

// Runs one invoice after another, so one that fails doesn't stop the rest, then says what happened.
async function runBulk(form, list, step, doneText, reload) {
  const failed = [];
  for (const [i, v] of list.entries()) {
    $(".bulk-progress", form).textContent = `Working on ${i + 1} of ${list.length}…`;
    try {
      await step(v);
    } catch (ex) {
      failed.push({ v, message: ex.message });
    }
  }
  const dlg = $("#dialog");
  if (form.isConnected) dlg.close();
  const ok = list.length - failed.length;
  if (!failed.length) toast(`${ok} ${ok === 1 ? "invoice" : "invoices"} ${doneText}`);
  else if (dlg.open) toast(`${ok} ${doneText}, ${failed.length} not done`, true);
  else {
    openDialog({
      title: `${ok} ${doneText}, ${failed.length} not done`,
      body: `<ul class="bulk-list">${failed.map(({ v, message }) => `<li><a href="#/invoices/${v.id}">${esc(invoiceName(v))}</a><div class="sub neg">${esc(message)}</div></li>`).join("")}</ul>`,
      cancelLabel: "Close",
    });
    $$(".bulk-list a", dlg).forEach((a) => a.addEventListener("click", () => dlg.close()));
  }
  // The person may have moved to another page while this ran.
  if ($("#inv-bulk")) await reload();
}

async function bulkApproveDialog(chosen, reload, btn) {
  // The list doesn't carry the checks shown on each invoice's own page, so fetch them first.
  const list = [];
  try {
    await busy(btn, async () => {
      for (let i = 0; i < chosen.length; i += 5) {
        list.push(...(await Promise.all(chosen.slice(i, i + 5).map((v) => api(`/invoices/${v.id}`)))));
      }
    });
  } catch (ex) {
    return toast(ex.message, true);
  }
  for (const v of list) {
    const missing = v.checks.filter((c) => /^(Supplier|Invoice date|Total) is missing$/.test(c));
    v.blocked = missing.length ? missing.join(". ") : v.duplicates.length && !v.duplicate_ok ? "Possible duplicate. Open it to check first" : "";
    // Amounts that don't add up are often a misread scan, so those start unticked.
    v.wrongSum = v.checks.some((c) => /^Lines add up to|does not equal the total$/.test(c));
  }
  const chosenIn = (f) => list.filter((v) => !v.blocked && f.querySelector(`[data-inv="${v.id}"]`).checked);
  const form = openDialog({
    title: "Approve invoices",
    wide: true,
    submitLabel: "Approve",
    body: `<ul class="bulk-list">${list
      .map((v) => `<li><label class="check"><input type="checkbox" data-inv="${v.id}" ${v.blocked ? "disabled" : v.wrongSum ? "" : "checked"} />
        <span class="grow">${esc(invoiceName(v))}<span class="sub">${fmtDate(v.invoice_date)}${v.receive_stock && !v.stock_already_received && v.kind !== "credit_note" ? " · adds to stock" : ""}</span></span>
        <strong>${v.kind === "credit_note" ? "−" : ""}${fmtMoney(v.total)}</strong></label>
        ${v.blocked ? `<div class="sub neg">Can't approve here: ${esc(v.blocked)}</div>` : v.checks.length ? `<div class="sub warn">${v.checks.map(esc).join(" · ")}</div>` : ""}</li>`)
      .join("")}</ul>
      <p class="right"><strong data-sum></strong></p>
      <p class="note" data-files hidden></p>
      ${can("payments.edit") ? `<label class="check"><input type="checkbox" name="also_pay" /> Also mark them as paid in full</label><div data-pay hidden>${bulkPayFields()}</div>` : ""}
      <p class="muted bulk-progress"></p>`,
    onSubmit: async (f) => {
      const go = chosenIn(f);
      if (!go.length) throw new Error("Tick at least one invoice");
      const payment = f.also_pay?.checked ? bulkPayment(f) : null;
      await runBulk(f, go, async (v) => {
        const posted = await api(`/invoices/${v.id}/approve`, { method: "POST" });
        // Receipts are recorded as paid when they are approved, so there may be nothing left to pay.
        if (!payment || !(posted.balance > 0)) return;
        await payInFull(posted, payment).catch((ex) => {
          throw new Error(`Approved, but not marked paid: ${ex.message}`);
        });
      }, payment ? "approved and paid" : "approved", reload);
      return false;
    },
  });
  const refresh = () => {
    const go = chosenIn(form);
    $("[data-sum]", form).textContent = `${go.length} to approve · ${fmtMoney(sumOwed(go, "total"))}`;
    const files = go.reduce((n, v) => n + v.documents.length, 0);
    $("[data-files]", form).hidden = !files;
    $("[data-files]", form).textContent = files ? filesDeletedText(files) : "";
    if (form.also_pay) {
      $("[data-pay]", form).hidden = !form.also_pay.checked;
      $("button[type=submit]", form).textContent = form.also_pay.checked ? "Approve & mark paid" : "Approve";
    }
  };
  form.addEventListener("change", refresh);
  refresh();
}

function bulkPayDialog(list, reload) {
  openDialog({
    title: `Mark ${list.length} ${list.length === 1 ? "invoice" : "invoices"} paid`,
    submitLabel: "Mark paid",
    body: `<ul class="bulk-list">${list
      .map((v) => `<li class="bulk-row"><span class="grow">${esc(invoiceName(v))}${v.paid > 0 ? `<span class="sub">Part paid, this pays the rest</span>` : ""}</span><strong>${v.kind === "credit_note" ? "−" : ""}${fmtMoney(v.balance)}</strong></li>`)
      .join("")}</ul>
      <p class="right"><strong>Total ${fmtMoney(sumOwed(list, "balance"))}</strong></p>
      ${bulkPayFields()}<p class="muted bulk-progress"></p>`,
    onSubmit: async (f) => {
      const payment = bulkPayment(f);
      await runBulk(f, list, (v) => payInFull(v, payment), "marked paid", reload);
      return false;
    },
  });
}

// ---------- review / detail ----------

async function loadInvoiceReview(main, id) {
  const [v, suppliers, items] = await Promise.all([api(`/invoices/${id}`), api("/suppliers"), api("/items")]);
  const editable = ["review", "pending_approval"].includes(v.status) && can("invoices.edit");
  const ocrF = v.ocr_fields || {};
  const ocrInfo = (key) => {
    const f = ocrF[key];
    if (!f || !editable) return "";
    const low = f.confidence < 70;
    return ` class="${low ? "ocr-low" : "ocr"}" title="Read by OCR (${f.confidence}% sure)${f.line ? ": " + esc(f.line) : ""}. Please check."`;
  };
  const ocrTag = (key) => (ocrF[key] && editable ? `<span class="ocr-tag ${ocrF[key].confidence < 70 ? "low" : ""}">${ocrF[key].confidence < 70 ? "check!" : "OCR"}</span>` : "");
  const dis = editable ? "" : "disabled";
  const cats = state.meta.categories || [];
  const supplierKnown = v.supplier_id || !v.supplier_name;

  main.innerHTML = `<div class="page-head"><a href="#/invoices" class="btn ghost small">← Invoices</a>
      <h1>${esc(v.invoice_no || KIND_LABELS[v.kind])} <span class="muted">#${v.id}</span></h1> ${invoiceStatusBadges(v)}<span class="spacer"></span><span id="inv-next"></span></div>
    ${v.unread && can("invoices.edit") ? `<div class="scan-note" id="inv-reading">${scanJobFor(id) ? `<span>Reading the scan… the details fill in by themselves when it is done.</span>` : `<span>This scan has not been read yet.</span><button class="btn small">Read it now</button>`}</div>` : ""}
    <div class="review">
      <div class="viewer card">
        <div class="viewer-tabs">${v.documents.map((d, i) => `<button class="chip ${i === 0 ? "active" : ""}" data-doc="${d.id}" data-mime="${esc(d.mime)}">${i + 1}. ${esc(d.filename)}</button>`).join("")}
          ${editable ? `<label class="chip add">+ Add file<input type="file" accept="image/*,application/pdf" id="add-doc" hidden /></label>` : ""}</div>
        <div id="viewer-body" class="viewer-body">${v.documents.length ? "" : `<p class="empty">${v.files_deleted ? "The photos were deleted when this invoice was approved." : "No file attached."}${editable ? " Use “+ Add file” to attach the invoice or receipt." : ""}</p>`}</div>
      </div>
      <form id="inv-form" class="card inv-form" autocomplete="off">
        ${v.ocr_confidence != null && editable ? `<p class="note ${v.ocr_confidence < 70 ? "bad" : ""}">Fields marked <span class="ocr-tag">OCR</span> were read from the scan (overall ${v.ocr_confidence}% sure). Compare them with the picture and correct anything wrong.</p>` : ""}
        ${v.status === "rejected" || v.status === "void" ? `<p class="note bad">${v.status === "void" ? "Voided" : "Rejected"}: ${esc(v.reject_reason || "")}</p>` : ""}
        <div class="row">
          <label>Type <select name="kind" ${dis}>${options(Object.entries(KIND_LABELS), v.kind)}</select></label>
          <label>Category <select name="category" ${v.status === "void" ? "disabled" : ""}>${options(cats, v.category, { blank: "—" })}</select></label>
        </div>
        <label>Supplier ${ocrTag("supplier_name")}
          <div class="input-row"><select name="supplier_id" ${dis}${ocrInfo("supplier_id")}>${options(suppliers.filter((s) => s.active !== false || s.id === v.supplier_id), v.supplier_id, { blank: supplierKnown ? "— choose —" : `Not in list: “${v.supplier_name}”` })}</select>
          ${editable && can("suppliers.add") ? `<button type="button" class="btn small" id="new-sup">+ New</button>` : ""}</div></label>
        <div class="row3">
          <label>Invoice no ${ocrTag("invoice_no")}<input name="invoice_no" value="${esc(v.invoice_no || "")}" ${dis}${ocrInfo("invoice_no")} /></label>
          <label>Invoice date ${ocrTag("invoice_date")}<input type="date" name="invoice_date" value="${esc(v.invoice_date || "")}" ${dis}${ocrInfo("invoice_date")} /></label>
          <label>Due date ${ocrTag("due_date")}<input type="date" name="due_date" value="${esc(v.due_date || "")}" ${dis}${ocrInfo("due_date")} placeholder="from supplier terms" /></label>
        </div>
        <div class="row3">
          <label>PO reference ${ocrTag("po_ref")}<input name="po_ref" value="${esc(v.po_ref || "")}" ${dis}${ocrInfo("po_ref")} placeholder="e.g. PO-202612-00001" /></label>
          <label>Accounting date <input type="date" name="accounting_date" value="${esc(v.accounting_date || "")}" ${dis} /></label>
          <label ${v.kind === "receipt" ? "" : "hidden"} id="paid-method">Paid by <select name="paid_method" ${dis}>${options(Object.entries(METHOD_LABELS), v.paid_method || "cash")}</select></label>
        </div>
        <h3>Lines</h3>
        <div class="table-wrap lines-wrap"><table class="lines">
          <thead><tr><th>Description</th><th>Stock item</th><th class="num">Qty</th><th>Unit</th><th class="num">Unit price</th><th class="num">Line total</th><th class="num" title="How many stock units this line adds">Adds to stock</th><th></th></tr></thead>
          <tbody id="lines-body"></tbody></table></div>
        ${editable ? `<button type="button" class="btn small" id="add-line">+ Add line</button>` : ""}
        <div class="totals">
          <label>Subtotal ${ocrTag("subtotal")}<input name="subtotal" type="number" step="0.01" value="${v.subtotal || ""}" ${dis}${ocrInfo("subtotal")} /></label>
          <label>Discount ${ocrTag("discount")}<input name="discount" type="number" step="0.01" value="${v.discount || ""}" ${dis}${ocrInfo("discount")} /></label>
          <label>Tax (SST) ${ocrTag("tax")}<input name="tax" type="number" step="0.01" value="${v.tax || ""}" ${dis}${ocrInfo("tax")} /></label>
          <label><strong>Total (RM)</strong> ${ocrTag("total")}<input name="total" type="number" step="0.01" value="${v.total || ""}" ${dis}${ocrInfo("total")} class="big-input" /></label>
        </div>
        <p class="muted small-print" id="lines-sum"></p>
        <label class="check"><input type="checkbox" name="receive_stock" ${v.receive_stock ? "checked" : ""} ${dis} /> Add the linked lines to stock when approved (leave off if the delivery was already received)</label>
        <label>Notes <textarea name="notes" rows="2" ${v.status === "void" ? "disabled" : ""}>${esc(v.notes || "")}</textarea></label>

        ${v.matching ? `<div class="card match"><strong>Matched to ${can("purchasing.view") ? `<a href="#/purchasing/po/${v.po_id}">${esc(v.matching.po_no)}</a>` : esc(v.matching.po_no)}</strong>
          ${v.matching.deliveries.length ? ` · received on ${esc(v.matching.deliveries.join(", "))}` : " · nothing received yet"}
          <table><thead><tr><th>Item</th><th class="num">Ordered</th><th class="num">Received</th><th class="num">This invoice</th><th class="num">PO price</th><th class="num">Invoice price</th></tr></thead>
          <tbody>${v.matching.lines.map((m) => `<tr><td>${esc(m.item)}</td><td class="num">${fmtNum(m.ordered)}</td><td class="num">${fmtNum(m.received)}</td>
            <td class="num ${m.invoiced > (v.matching.deliveries.length ? m.received : m.ordered) + 0.001 ? "neg" : ""}">${fmtNum(m.invoiced)}</td>
            <td class="num">${m.po_price != null ? fmtMoney(m.po_price, 4) : ""}</td><td class="num">${m.inv_price != null ? fmtMoney(m.inv_price, 4) : ""}</td></tr>`).join("")}</tbody></table>
          <p class="muted small-print">Quantities in stock units.${v.stock_already_received ? " Stock was already added by the delivery, so this invoice only records the bill." : ""}</p></div>` : ""}
        ${v.checks.length && v.status !== "posted" && v.status !== "void" ? `<div class="checks"><strong>Before approving:</strong><ul>${v.checks.map((c) => `<li>${esc(c)}</li>`).join("")}</ul></div>` : ""}
        ${v.duplicates.length ? `<div class="checks bad"><strong>Possible duplicate:</strong><ul>${v.duplicates.map((d) => `<li><a href="#/invoices/${d.id}">#${d.id} ${esc(d.supplier_name || "")} ${esc(d.invoice_no || "")}</a> · ${fmtDate(d.invoice_date)} · ${fmtMoney(d.total)} · ${esc(invoiceStatusText(d.status))} — ${esc(d.why)}</li>`).join("")}</ul>
          ${can("invoices.approve") && ["review", "pending_approval"].includes(v.status) ? `<label class="check"><input type="checkbox" name="duplicate_ok" ${v.duplicate_ok ? "checked" : ""}/> I checked: this is NOT a duplicate</label>` : ""}</div>` : ""}

        <div class="dialog-actions wrap">
          ${["review", "pending_approval"].includes(v.status) && can("invoices.approve") ? `<button type="button" class="btn ghost danger" id="inv-reject">Reject</button>` : ""}
          ${["review", "pending_approval"].includes(v.status) && can("invoices.edit") && v.created_by === state.user.username && !v.documents.length && !v.total ? `<button type="button" class="btn ghost danger" id="inv-discard">Discard</button>` : ""}
          ${(v.status === "pending_approval" || v.status === "rejected") && can("invoices.approve") ? `<button type="button" class="btn ghost" id="inv-reopen">Back to review</button>` : ""}
          ${v.status === "posted" && can("invoices.approve") ? `<button type="button" class="btn ghost danger" id="inv-void">Void</button>` : ""}
          <span class="spacer"></span>
          ${editable || (v.status === "posted" && can("invoices.edit")) ? `<button type="submit" class="btn">Save</button>` : ""}
          ${v.status === "review" && can("invoices.edit") ? `<button type="button" class="btn primary" id="inv-submit">Checked → send for approval</button>` : ""}
          ${["review", "pending_approval"].includes(v.status) && can("invoices.approve") ? `<button type="button" class="btn primary" id="inv-approve">Approve & post</button>` : ""}
        </div>
      </form>
    </div>
    ${v.status === "posted" && can("payments.view") ? `<div class="card section"><div class="page-head"><h2>Payments</h2>${invoiceStatusBadges(v)}<span class="spacer"></span>
        <span>Paid ${fmtMoney(v.paid)} of ${fmtMoney(v.total)} · <strong>Balance ${fmtMoney(v.balance)}</strong></span>
        ${can("payments.edit") && v.balance > 0 ? `<button class="btn primary" id="add-pay">Record payment</button>` : ""}</div>
      ${tableHtml(
        [["paid_on", "Date", "date"], ["method", "Method", null, (m) => METHOD_LABELS[m] || m], ["reference", "Reference"], ["amount", "Amount", "money"], ["proof", "Proof", "html"], ["created_by", "Recorded by"], ["del", "", "html"]],
        v.payments.map((p) => ({ ...p, proof: p.document_id ? `<button class="link" data-doc-open="${p.document_id}">View</button>` : "", del: can("payments.edit") ? `<button class="btn small ghost danger" data-del-pay="${p.id}">Remove</button>` : "" })),
        { empty: "No payments yet." }
      )}</div>` : ""}
    <details class="card section"><summary>Text read from the scan</summary><pre class="ocr-text">${esc(v.ocr_text || "No text was read.")}</pre></details>
    ${can("audit.view") ? `<details class="card section" id="inv-audit"><summary>Change history</summary><div></div></details>` : ""}
    <p class="muted small-print">Created by ${esc(v.created_by || "")} ${fmtDateTime(v.created_at)}${v.verified_by ? ` · checked by ${esc(v.verified_by)}` : ""}${v.approved_by ? ` · approved by ${esc(v.approved_by)} ${fmtDateTime(v.approved_at)}` : ""}</p>`;

  // ----- reading in the background -----
  $("#inv-reading button")?.addEventListener("click", (e) =>
    busy(e.currentTarget, () => readSaved([v])).then(() => $("#inv-reading") && ($("#inv-reading").innerHTML = "<span>Reading the scan… the details fill in by themselves when it is done.</span>"), (ex) => toast(ex.message, true))
  );
  if (v.unread) {
    const form = $("#inv-form");
    let touched = false;
    form.addEventListener("input", () => (touched = true));
    const onScan = (e) => {
      if (!main.contains(form)) return window.removeEventListener("scan-change", onScan);
      if (e.detail?.id !== id || scanBusy(e.detail)) return;
      window.removeEventListener("scan-change", onScan);
      if (!touched) loadInvoiceReview(main, id);
      else $("#inv-reading").innerHTML = "<span>The scan has been read. Open this invoice again to see it, or keep typing and save your own details.</span>";
    };
    window.addEventListener("scan-change", onScan);
  }
  // A way straight to the next one, so a pile of invoices can be checked without going back to the list.
  if (can("invoices.edit")) {
    apiCall("/invoices?status=review").then((rows) => {
      const ids = rows.map((r) => r.id).filter((x) => x !== id).sort((a, b) => a - b);
      const next = ids.find((x) => x > id) ?? ids[0];
      const box = $("#inv-next");
      if (next && main.contains(box)) box.innerHTML = `<a class="btn small" href="#/invoices/${next}">Next to check (${ids.length}) →</a>`;
    }).catch(() => {});
  }

  // ----- viewer -----
  const showDoc = async (docId, mime) => {
    const body = $("#viewer-body");
    body.innerHTML = `<p class="muted">Loading…</p>`;
    try {
      const url = await documentUrl(docId);
      body.innerHTML = /pdf/.test(mime) ? `<iframe src="${url}" title="Invoice file"></iframe>` : `<img src="${url}" alt="Invoice scan" class="fit" />`;
      $("img", body)?.addEventListener("click", (e) => e.target.classList.toggle("fit"));
    } catch (ex) {
      body.innerHTML = `<p class="error">${esc(ex.message)}</p>`;
    }
  };
  $$(".viewer-tabs [data-doc]", main).forEach((b) =>
    b.addEventListener("click", () => {
      $$(".viewer-tabs .chip", main).forEach((x) => x.classList.toggle("active", x === b));
      showDoc(b.dataset.doc, b.dataset.mime);
    })
  );
  if (v.documents.length) showDoc(v.documents[0].id, v.documents[0].mime);
  $$("[data-doc-open]", main).forEach((b) => b.addEventListener("click", async () => window.open(await documentUrl(b.dataset.docOpen), "_blank")));

  $("#add-doc")?.addEventListener("change", async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      const blob = isImage(file) ? (await prepareImage(file)).blob : file;
      const doc = await uploadFile(blob, file.name);
      await api(`/invoices/${id}`, { method: "PUT", body: { document_ids: [...v.documents.map((d) => d.id), doc.id] } });
      loadInvoiceReview(main, id);
    } catch (ex) {
      toast(ex.message, true);
    }
  });

  // ----- lines -----
  const itemOpts = (sel) => options(items.map((i) => [i.id, `${i.name} (${i.unit})`]), sel, { blank: "— expense only —" });
  const itemById = new Map(items.map((i) => [i.id, i]));
  const lineRow = (l = {}) => {
    const it = itemById.get(l.item_id);
    const flag = l.price_flag ? `<span class="badge ${Math.abs(l.price_flag.change_pct) >= 25 ? "bad" : "warn"}" title="Last cost ${fmtMoney(l.price_flag.last_cost, 4)} → now ${fmtMoney(l.price_flag.new_cost, 4)} per ${esc(it?.unit || "unit")}">${l.price_flag.change_pct > 0 ? "▲" : "▼"} ${Math.abs(l.price_flag.change_pct)}%</span>` : "";
    return `<tr>
      <td><input name="description" value="${esc(l.description || "")}" ${dis} /></td>
      <td><select name="item_id" ${dis}>${itemOpts(l.item_id)}</select>${flag}</td>
      <td><input name="qty" type="number" step="0.001" class="num" value="${l.qty ?? 1}" ${dis} /></td>
      <td><input name="unit" value="${esc(l.unit || "")}" class="short" ${dis} /></td>
      <td><input name="unit_price" type="number" step="0.0001" class="num" value="${l.unit_price ?? ""}" ${dis} /></td>
      <td><input name="line_total" type="number" step="0.01" class="num" value="${l.line_total ?? ""}" ${dis} /></td>
      <td><input name="stock_qty" type="number" step="0.001" class="num" value="${l.stock_qty ?? ""}" placeholder="${l.effective_stock_qty ?? ""}" ${dis} title="Leave blank to use qty × units per purchase" /></td>
      <td>${editable ? `<button type="button" class="btn small ghost danger" data-del-line>✕</button>` : ""}</td></tr>`;
  };
  $("#lines-body").innerHTML = v.lines.map(lineRow).join("") || (editable ? lineRow() : `<tr><td colspan="8" class="muted">No lines.</td></tr>`);
  const updateSum = () => {
    const sum = $$("#lines-body tr").reduce((s, tr) => s + (Number($("[name=line_total]", tr)?.value) || 0), 0);
    $("#lines-sum").textContent = $$("#lines-body tr [name=line_total]").length ? `Lines add up to ${fmtMoney(sum)}` : "";
  };
  updateSum();
  $("#add-line")?.addEventListener("click", () => {
    $("#lines-body").insertAdjacentHTML("beforeend", lineRow());
    updateSum();
  });
  $("#lines-body").addEventListener("click", (e) => {
    if (e.target.closest("[data-del-line]")) {
      e.target.closest("tr").remove();
      updateSum();
    }
  });
  $("#lines-body").addEventListener("input", (e) => {
    const tr = e.target.closest("tr");
    if (["qty", "unit_price"].includes(e.target.name)) {
      const q = Number($("[name=qty]", tr).value);
      const p = Number($("[name=unit_price]", tr).value);
      if (q && p) $("[name=line_total]", tr).value = (Math.round(q * p * 100) / 100).toFixed(2);
    }
    if (e.target.name === "item_id") {
      const it = itemById.get(Number(e.target.value));
      if (it && !$("[name=unit]", tr).value) $("[name=unit]", tr).value = it.purchase_unit || it.unit;
    }
    updateSum();
  });

  const form = $("#inv-form");
  form.kind.addEventListener("change", () => ($("#paid-method").hidden = form.kind.value !== "receipt"));
  // Clear the OCR highlight once someone has looked at and touched the field.
  form.addEventListener("input", (e) => e.target.classList.remove("ocr", "ocr-low"));

  const collect = () => {
    const fd = new FormData(form);
    const body = {
      kind: fd.get("kind"), category: fd.get("category") || null, supplier_id: fd.get("supplier_id") || null,
      invoice_no: fd.get("invoice_no"), invoice_date: fd.get("invoice_date") || null, due_date: fd.get("due_date") || null,
      accounting_date: fd.get("accounting_date") || null, po_ref: fd.get("po_ref"), paid_method: fd.get("paid_method"),
      subtotal: fd.get("subtotal") || 0, discount: fd.get("discount") || 0, tax: fd.get("tax") || 0, total: fd.get("total") || 0,
      receive_stock: form.receive_stock.checked, notes: fd.get("notes"),
      lines: $$("#lines-body tr").filter((tr) => $("[name=description]", tr)).map((tr) => ({
        description: $("[name=description]", tr).value, item_id: $("[name=item_id]", tr).value || null, qty: $("[name=qty]", tr).value,
        unit: $("[name=unit]", tr).value, unit_price: $("[name=unit_price]", tr).value || 0, line_total: $("[name=line_total]", tr).value || null,
        stock_qty: $("[name=stock_qty]", tr).value || null,
      })),
    };
    if (!body.supplier_id && v.supplier_name && !v.supplier_id) body.supplier_name = v.supplier_name;
    if (form.duplicate_ok) body.duplicate_ok = form.duplicate_ok.checked;
    if (!editable) return { category: body.category, notes: body.notes };
    return body;
  };
  const save = () => api(`/invoices/${id}`, { method: "PUT", body: collect() });
  const act = async (fn, msg) => {
    try {
      await fn();
      if (msg) toast(msg);
      loadInvoiceReview(main, id);
    } catch (ex) {
      toast(ex.message, true);
    }
  };

  form.addEventListener("submit", (e) => {
    e.preventDefault();
    act(save, "Saved");
  });
  $("#inv-submit")?.addEventListener("click", () => act(async () => (await save(), await api(`/invoices/${id}/submit`, { method: "POST" })), "Sent for approval"));
  $("#inv-approve")?.addEventListener("click", () =>
    act(async () => {
      await save();
      const ok = await confirmDialog("Approve & post", `Post this ${KIND_LABELS[form.kind.value].toLowerCase()} for ${fmtMoney(form.total.value)}?${form.receive_stock.checked ? " Linked lines will be added to stock." : ""}${v.documents.length ? ` ${filesDeletedText(v.documents.length)}` : ""}`, { okLabel: "Approve & post" });
      if (!ok) throw new Error("Not approved");
      await api(`/invoices/${id}/approve`, { method: "POST", body: { duplicate_ok: form.duplicate_ok?.checked || false } });
    }, "Approved and posted")
  );
  $("#inv-reject")?.addEventListener("click", async () => {
    const reason = await confirmDialog("Reject invoice", "Why is it rejected?", { okLabel: "Reject", input: "Reason" });
    if (reason) act(() => api(`/invoices/${id}/reject`, { method: "POST", body: { reason } }), "Rejected");
  });
  $("#inv-reopen")?.addEventListener("click", () => act(() => api(`/invoices/${id}/reopen`, { method: "POST" }), "Back in review"));
  $("#inv-void")?.addEventListener("click", async () => {
    const reason = await confirmDialog("Void invoice", "Voiding reverses any stock it added. Why?", { okLabel: "Void", input: "Reason" });
    if (reason) act(() => api(`/invoices/${id}/void`, { method: "POST", body: { reason } }), "Voided");
  });
  $("#inv-discard")?.addEventListener("click", async () => {
    const reason = "Discarded empty draft";
    act(() => api(`/invoices/${id}/reject`, { method: "POST", body: { reason } }), "Discarded");
  });
  $("#new-sup")?.addEventListener("click", () =>
    openDialog({
      title: "New supplier",
      body: `<label>Name <input name="name" required value="${esc(v.supplier_id ? "" : v.supplier_name || "")}" /></label>
        <label>Payment terms (days) <input name="payment_terms_days" type="number" min="0" value="${ocrF.terms_days?.value ?? 30}" /></label>`,
      onSubmit: async (f) => {
        const s = await api("/suppliers", { method: "POST", body: { name: f.name.value, payment_terms_days: f.payment_terms_days.value } });
        await api(`/invoices/${id}`, { method: "PUT", body: { ...collect(), supplier_id: s.id } });
        loadInvoiceReview(main, id);
      },
    })
  );

  // ----- payments -----
  $("#add-pay")?.addEventListener("click", () =>
    openDialog({
      title: "Record payment",
      body: `<div class="row"><label>Date <input type="date" name="paid_on" value="${today()}" required /></label>
        <label>Amount (RM) <input type="number" name="amount" step="0.01" min="0.01" value="${v.balance.toFixed(2)}" required /></label></div>
        <div class="row"><label>Method <select name="method">${options(Object.entries(METHOD_LABELS), "bank_transfer")}</select></label>
        <label>Reference <input name="reference" placeholder="e.g. bank ref" /></label></div>
        <label>Proof of payment (optional) <input type="file" name="proof" accept="image/*,application/pdf" /></label>`,
      onSubmit: async (f) => {
        let document_id = null;
        const file = f.proof.files[0];
        if (file) document_id = (await uploadFile(isImage(file) ? (await prepareImage(file)).blob : file, file.name)).id;
        await api(`/invoices/${id}/payments`, { method: "POST", body: { paid_on: f.paid_on.value, amount: f.amount.value, method: f.method.value, reference: f.reference.value, document_id } });
        toast("Payment recorded");
        loadInvoiceReview(main, id);
      },
    })
  );
  $$("[data-del-pay]", main).forEach((b) =>
    b.addEventListener("click", async () => {
      if (!(await confirmDialog("Remove payment", "Remove this payment record?", { okLabel: "Remove" }))) return;
      act(() => api(`/payments/${b.dataset.delPay}`, { method: "DELETE" }), "Payment removed");
    })
  );
  $("#inv-audit")?.addEventListener("toggle", async (e) => {
    if (!e.target.open) return;
    const rows = await api(`/audit?entity=invoice&entity_id=${id}`);
    $("div", e.target).innerHTML = auditTable(rows);
  });
}
