/* Free-tool engines for the Crewkat marketing site (2026-12-20).
   Everything runs in the visitor's browser: calculators compute live,
   and the document tools (invoice generator + templates) persist to
   localStorage on this device only. Nothing is uploaded anywhere. */
(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const num = (el, fallback = 0) => {
    if (!el) return fallback;
    const v = parseFloat(String(el.value).replace(/[^0-9.\-]/g, ""));
    return Number.isFinite(v) ? v : fallback;
  };
  const money = (v, dp = 2) =>
    "$" + v.toLocaleString("en-US", { minimumFractionDigits: dp, maximumFractionDigits: dp });
  const plain = (v, dp = 2) =>
    v.toLocaleString("en-US", { minimumFractionDigits: dp, maximumFractionDigits: dp });
  const on = (el, evt, fn) => el && el.addEventListener(evt, fn);

  /* ---------------- Hourly rate calculator ---------------- */
  const rateRoot = $("rate-tool");
  if (rateRoot) {
    const ids = ["rate-pay", "rate-weeks", "rate-hours", "rate-billable", "rate-crew", "rate-wage", "rate-burden", "rate-overhead", "rate-margin"];
    const els = Object.fromEntries(ids.map((i) => [i, $(i)]));
    const calc = () => {
      const pay = num(els["rate-pay"]);
      const weeks = Math.max(num(els["rate-weeks"], 48), 1);
      const hours = Math.max(num(els["rate-hours"], 40), 1);
      const billablePct = Math.min(Math.max(num(els["rate-billable"], 65), 1), 100) / 100;
      const crew = Math.max(num(els["rate-crew"], 2), 1); // total people incl. owner
      const wage = num(els["rate-wage"]);
      const burden = num(els["rate-burden"]) / 100;
      const overhead = num(els["rate-overhead"]);
      const margin = Math.min(Math.max(num(els["rate-margin"], 15), 0), 90) / 100;

      const hoursPerPerson = weeks * hours;
      const billableHours = crew * hoursPerPerson * billablePct;
      const crewLabor = Math.max(crew - 1, 0) * wage * hoursPerPerson * (1 + burden);
      const annualCosts = pay + crewLabor + overhead;
      const costPerHour = billableHours > 0 ? annualCosts / billableHours : 0;
      const rate = margin < 1 ? costPerHour / (1 - margin) : 0;

      $("rate-out-hours").textContent = plain(billableHours, 0) + " hrs";
      $("rate-out-costs").textContent = money(annualCosts, 0);
      $("rate-out-cost").textContent = money(costPerHour);
      $("rate-out-profit").textContent = money(rate - costPerHour);
      $("rate-out-rate").textContent = money(rate);
      $("rate-out-revenue").textContent = money(rate * billableHours, 0);
    };
    ids.forEach((i) => { on(els[i], "input", calc); on(els[i], "change", calc); });
    calc();
  }

  /* ---------------- Markup vs margin calculator ---------------- */
  const mmRoot = $("margin-tool");
  if (mmRoot) {
    const cost = $("mm-cost"), markupIn = $("mm-markup"), marginIn = $("mm-margin"), priceIn = $("mm-price");
    let last = "markup";
    const fromMarkup = () => {
      const c = num(cost), m = num(markupIn) / 100;
      const price = c * (1 + m);
      marginIn.value = (m === -1 ? 0 : (price > 0 ? ((price - c) / price) * 100 : 0)).toFixed(1);
      priceIn.value = price > 0 ? price.toFixed(2) : "";
      render(c, price);
    };
    const fromMargin = () => {
      const c = num(cost), g = Math.min(num(marginIn), 99.9) / 100;
      const price = g < 1 ? c / (1 - g) : 0;
      markupIn.value = (c > 0 ? ((price - c) / c) * 100 : 0).toFixed(1);
      priceIn.value = price > 0 ? price.toFixed(2) : "";
      render(c, price);
    };
    const fromPrice = () => {
      const c = num(cost), p = num(priceIn);
      markupIn.value = (c > 0 ? ((p - c) / c) * 100 : 0).toFixed(1);
      marginIn.value = (p > 0 ? ((p - c) / p) * 100 : 0).toFixed(1);
      render(c, p);
    };
    const render = (c, p) => {
      $("mm-out-profit").textContent = money(p - c);
      $("mm-out-markup").textContent = (c > 0 ? ((p - c) / c) * 100 : 0).toFixed(1) + "%";
      $("mm-out-margin").textContent = (p > 0 ? ((p - c) / p) * 100 : 0).toFixed(1) + "%";
      $("mm-out-price").textContent = money(p);
    };
    on(cost, "input", () => (last === "margin" ? fromMargin() : last === "price" ? fromPrice() : fromMarkup()));
    on(markupIn, "input", () => { last = "markup"; fromMarkup(); });
    on(marginIn, "input", () => { last = "margin"; fromMargin(); });
    on(priceIn, "input", () => { last = "price"; fromPrice(); });
    fromMarkup();
  }

  /* ---------------- Concrete calculator ---------------- */
  const ccRoot = $("concrete-tool");
  if (ccRoot) {
    const ids = ["cc-length", "cc-width", "cc-thick", "cc-count", "cc-waste"];
    const els = Object.fromEntries(ids.map((i) => [i, $(i)]));
    const dia = $("cc-diameter"), shapeSel = $("cc-shape");
    const calc = () => {
      const thickFt = num(els["cc-thick"], 4) / 12;
      const count = Math.max(num(els["cc-count"], 1), 1);
      let cuFt = 0;
      if (shapeSel && shapeSel.value === "round") {
        const r = num(dia) / 2;
        cuFt = Math.PI * r * r * thickFt * count;
      } else {
        cuFt = num(els["cc-length"]) * num(els["cc-width"]) * thickFt * count;
      }
      const waste = 1 + num(els["cc-waste"], 10) / 100;
      const yards = (cuFt / 27) * waste;
      $("cc-out-yards").textContent = plain(yards, 2) + " yd³";
      $("cc-out-cuft").textContent = plain(cuFt * waste, 1) + " ft³";
      $("cc-out-80").textContent = plain(Math.ceil((cuFt * waste) / 0.6), 0) + " bags";
      $("cc-out-60").textContent = plain(Math.ceil((cuFt * waste) / 0.45), 0) + " bags";
    };
    ids.forEach((i) => { on(els[i], "input", calc); on(els[i], "change", calc); });
    on(dia, "input", calc);
    on(shapeSel, "change", () => {
      const round = shapeSel.value === "round";
      $("cc-rect-fields").style.display = round ? "none" : "";
      $("cc-round-fields").style.display = round ? "" : "none";
      calc();
    });
    calc();
  }

  /* ---------------- Paint calculator ---------------- */
  const pcRoot = $("paint-tool");
  if (pcRoot) {
    const ids = ["pc-length", "pc-width", "pc-height", "pc-coats", "pc-doors", "pc-windows", "pc-coverage", "pc-ceiling"];
    const els = Object.fromEntries(ids.map((i) => [i, $(i)]));
    const calc = () => {
      const L = num(els["pc-length"]), W = num(els["pc-width"]), H = num(els["pc-height"], 8);
      let area = 2 * (L + W) * H;
      if (els["pc-ceiling"] && els["pc-ceiling"].checked) area += L * W;
      area -= num(els["pc-doors"]) * 21 + num(els["pc-windows"]) * 15;
      area = Math.max(area, 0);
      const coats = Math.max(num(els["pc-coats"], 2), 1);
      const coverage = Math.max(num(els["pc-coverage"], 350), 1);
      const gallons = (area * coats) / coverage;
      $("pc-out-area").textContent = plain(area, 0) + " sq ft";
      $("pc-out-gallons").textContent = plain(gallons, 1) + " gal";
      $("pc-out-buy").textContent = Math.ceil(gallons) + (Math.ceil(gallons) === 1 ? " gallon" : " gallons");
    };
    ids.forEach((i) => { on(els[i], "input", calc); on(els[i], "change", calc); });
    calc();
  }

  /* ---------------- Flooring & tile calculator ---------------- */
  const fcRoot = $("flooring-tool");
  if (fcRoot) {
    const ids = ["fc-length", "fc-width", "fc-waste", "fc-tile", "fc-box"];
    const els = Object.fromEntries(ids.map((i) => [i, $(i)]));
    const calc = () => {
      const area = num(els["fc-length"]) * num(els["fc-width"]);
      const waste = 1 + num(els["fc-waste"], 10) / 100;
      const needed = area * waste;
      const tileIn = num(els["fc-tile"], 12);
      const tileSqFt = tileIn > 0 ? (tileIn * tileIn) / 144 : 0;
      const boxCov = num(els["fc-box"], 20);
      $("fc-out-area").textContent = plain(area, 0) + " sq ft";
      $("fc-out-needed").textContent = plain(needed, 0) + " sq ft";
      $("fc-out-tiles").textContent = tileSqFt > 0 ? plain(Math.ceil(needed / tileSqFt), 0) + " tiles" : "—";
      $("fc-out-boxes").textContent = boxCov > 0 ? plain(Math.ceil(needed / boxCov), 0) + " boxes" : "—";
    };
    ids.forEach((i) => { on(els[i], "input", calc); on(els[i], "change", calc); });
    calc();
  }

  /* ---------------- Document tools (invoice generator + templates) ---------------- */
  document.querySelectorAll("[data-doc-tool]").forEach((root) => {
    const type = root.getAttribute("data-doc-tool");
    const prices = root.getAttribute("data-prices") !== "off";
    const storeKey = "crewkat-doc-" + type;
    const tbody = root.querySelector("[data-items]");
    const addBtn = root.querySelector("[data-add-row]");
    const fields = root.querySelectorAll("[data-field]");

    const blankRow = () => ({ desc: "", qty: "1", rate: "" });
    let items = [blankRow(), blankRow(), blankRow()];

    const save = () => {
      try {
        const data = { items, fields: {} };
        fields.forEach((f) => { data.fields[f.getAttribute("data-field")] = f.value; });
        localStorage.setItem(storeKey, JSON.stringify(data));
      } catch (e) { /* private mode etc. — the tool still works */ }
    };
    const load = () => {
      try {
        const raw = localStorage.getItem(storeKey);
        if (!raw) return;
        const data = JSON.parse(raw);
        if (Array.isArray(data.items) && data.items.length) items = data.items;
        fields.forEach((f) => {
          const v = data.fields && data.fields[f.getAttribute("data-field")];
          if (typeof v === "string") f.value = v;
        });
      } catch (e) { /* corrupted storage — start fresh */ }
    };

    const totals = () => {
      let sub = 0;
      items.forEach((it) => { sub += (parseFloat(it.qty) || 0) * (parseFloat(it.rate) || 0); });
      const discEl = root.querySelector('[data-input="discount"]');
      const taxEl = root.querySelector('[data-input="tax"]');
      const paidEl = root.querySelector('[data-input="paid"]');
      const origEl = root.querySelector('[data-input="original"]');
      const disc = discEl ? Math.max(num(discEl), 0) : 0;
      const taxPct = taxEl ? num(taxEl) / 100 : 0;
      const afterDisc = Math.max(sub - disc, 0);
      const taxAmt = afterDisc * taxPct;
      const set = (name, val) => {
        const el = root.querySelector(`[data-total="${name}"]`);
        if (el) el.textContent = money(val);
      };
      set("subtotal", sub);
      set("changeTotal", sub);
      set("taxAmt", taxAmt);
      let grand = afterDisc + taxAmt;
      if (origEl) grand = num(origEl) + sub;
      set("grand", grand);
      if (paidEl) set("balance", Math.max(grand - num(paidEl), 0));
    };

    const render = () => {
      if (!tbody) return;
      tbody.innerHTML = "";
      items.forEach((it, idx) => {
        const tr = document.createElement("tr");
        const descTd = document.createElement("td");
        const descIn = document.createElement("input");
        descIn.type = "text"; descIn.value = it.desc; descIn.placeholder = "Description of work";
        descIn.setAttribute("aria-label", "Line item description");
        descIn.addEventListener("input", () => { items[idx].desc = descIn.value; save(); });
        descTd.appendChild(descIn); tr.appendChild(descTd);
        const qtyTd = document.createElement("td");
        qtyTd.className = "num"; qtyTd.style.width = "76px";
        const qtyIn = document.createElement("input");
        qtyIn.type = "number"; qtyIn.min = "0"; qtyIn.step = "any"; qtyIn.value = it.qty;
        qtyIn.setAttribute("aria-label", "Quantity");
        qtyIn.addEventListener("input", () => { items[idx].qty = qtyIn.value; renderAmounts(); save(); });
        qtyTd.appendChild(qtyIn); tr.appendChild(qtyTd);
        if (prices) {
          const rateTd = document.createElement("td");
          rateTd.className = "num"; rateTd.style.width = "110px";
          const rateIn = document.createElement("input");
          rateIn.type = "number"; rateIn.min = "0"; rateIn.step = "any"; rateIn.value = it.rate;
          rateIn.placeholder = "0.00";
          rateIn.setAttribute("aria-label", "Rate");
          rateIn.addEventListener("input", () => { items[idx].rate = rateIn.value; renderAmounts(); save(); });
          rateTd.appendChild(rateIn); tr.appendChild(rateTd);
          const amtTd = document.createElement("td");
          amtTd.className = "num"; amtTd.style.width = "110px";
          amtTd.setAttribute("data-amt", String(idx));
          tr.appendChild(amtTd);
        }
        const rmTd = document.createElement("td");
        rmTd.className = "row-remove no-print";
        const rm = document.createElement("button");
        rm.type = "button"; rm.textContent = "×"; rm.title = "Remove line";
        rm.setAttribute("aria-label", "Remove line");
        rm.addEventListener("click", () => { items.splice(idx, 1); if (!items.length) items.push(blankRow()); render(); save(); });
        rmTd.appendChild(rm); tr.appendChild(rmTd);
        tbody.appendChild(tr);
      });
      renderAmounts();
    };
    const renderAmounts = () => {
      if (!tbody || !prices) { totals(); return; }
      tbody.querySelectorAll("[data-amt]").forEach((cell) => {
        const it = items[Number(cell.getAttribute("data-amt"))] || { qty: 0, rate: 0 };
        cell.textContent = money((parseFloat(it.qty) || 0) * (parseFloat(it.rate) || 0));
      });
      totals();
    };

    load();
    render();
    totals();
    fields.forEach((f) => { on(f, "input", () => { save(); totals(); }); on(f, "change", () => { save(); totals(); }); });
    ["discount", "tax", "paid", "original"].forEach((n) => {
      const el = root.querySelector(`[data-input="${n}"]`);
      on(el, "input", totals);
    });
    on(addBtn, "click", () => { items.push(blankRow()); render(); save(); });
    const scope = root.parentElement || root;
    const printBtn = root.querySelector("[data-print]") || scope.querySelector("[data-print]");
    on(printBtn, "click", () => window.print());
    const clearBtn = root.querySelector("[data-clear]") || scope.querySelector("[data-clear]");
    on(clearBtn, "click", () => {
      try { localStorage.removeItem(storeKey); } catch (e) {}
      items = [blankRow(), blankRow(), blankRow()];
      fields.forEach((f) => { f.value = ""; });
      render(); totals();
    });
  });
})();
