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

  /* ---------------- Job pricing calculator (batch 2) ---------------- */
  const jpRoot = $("jp-tool");
  if (jpRoot) {
    const ids = ["jp-hours", "jp-rate", "jp-materials", "jp-other", "jp-mode", "jp-pct"];
    const els = Object.fromEntries(ids.map((i) => [i, $(i)]));
    const calc = () => {
      const hours = Math.max(num(els["jp-hours"]), 0);
      const labor = hours * num(els["jp-rate"]);
      const cost = labor + num(els["jp-materials"]) + num(els["jp-other"]);
      const pct = num(els["jp-pct"], 25);
      let price = 0;
      if (els["jp-mode"].value === "margin") {
        const g = Math.min(Math.max(pct, 0), 95) / 100;
        price = g < 1 ? cost / (1 - g) : 0;
      } else {
        price = cost * (1 + Math.max(pct, 0) / 100);
      }
      const profit = price - cost;
      $("jp-out-cost").textContent = money(cost);
      $("jp-out-price").textContent = money(price);
      $("jp-out-profit").textContent = money(profit);
      $("jp-out-markup").textContent = (cost > 0 ? (profit / cost) * 100 : 0).toFixed(1) + "%";
      $("jp-out-margin").textContent = (price > 0 ? (profit / price) * 100 : 0).toFixed(1) + "%";
      $("jp-out-perhour").textContent = hours > 0 ? money(price / hours) : "—";
    };
    ids.forEach((i) => { on(els[i], "input", calc); on(els[i], "change", calc); });
    calc();
  }

  /* ---------------- Labor burden calculator (batch 2) ---------------- */
  const lbRoot = $("lb-tool");
  if (lbRoot) {
    const ids = ["lb-wage", "lb-fica", "lb-futa", "lb-suta", "lb-comp", "lb-gl", "lb-benefits", "lb-hours"];
    const els = Object.fromEntries(ids.map((i) => [i, $(i)]));
    const calc = () => {
      const wage = Math.max(num(els["lb-wage"]), 0);
      const pcts = ["lb-fica", "lb-futa", "lb-suta", "lb-comp", "lb-gl"]
        .reduce((s, i) => s + Math.max(num(els[i]), 0), 0);
      const burden = (wage * pcts) / 100 + Math.max(num(els["lb-benefits"]), 0);
      const total = wage + burden;
      const hours = Math.max(num(els["lb-hours"], 2080), 0);
      $("lb-out-burden").textContent = money(burden);
      $("lb-out-pct").textContent = (wage > 0 ? (burden / wage) * 100 : 0).toFixed(1) + "%";
      $("lb-out-total").textContent = money(total);
      $("lb-out-annual").textContent = money(total * hours, 0);
      $("lb-out-annual-burden").textContent = money(burden * hours, 0);
    };
    ids.forEach((i) => { on(els[i], "input", calc); on(els[i], "change", calc); });
    calc();
  }

  /* ---------------- Roofing calculator (batch 2) ---------------- */
  const rcRoot = $("rc-tool");
  if (rcRoot) {
    const ids = ["rc-length", "rc-width", "rc-overhang", "rc-pitch", "rc-waste"];
    const els = Object.fromEntries(ids.map((i) => [i, $(i)]));
    const calc = () => {
      const oh = (Math.max(num(els["rc-overhang"]), 0) * 2) / 12;
      const mult = num(els["rc-pitch"], 1.118) || 1;
      const area = (num(els["rc-length"]) + oh) * (num(els["rc-width"]) + oh) * mult;
      const squares = area / 100;
      const order = squares * (1 + Math.max(num(els["rc-waste"], 10), 0) / 100);
      $("rc-out-area").textContent = plain(area, 0) + " sq ft";
      $("rc-out-squares").textContent = plain(squares, 1) + " squares";
      $("rc-out-order").textContent = plain(order, 1) + " squares";
      $("rc-out-bundles").textContent = plain(Math.ceil(order * 3), 0) + " bundles";
      $("rc-out-rolls").textContent = plain(Math.ceil(order / 4), 0) + " rolls";
    };
    ids.forEach((i) => { on(els[i], "input", calc); on(els[i], "change", calc); });
    calc();
  }

  /* ---------------- Mulch calculator (batch 2) ---------------- */
  const mcRoot = $("mc-tool");
  if (mcRoot) {
    const ids = ["mc-length", "mc-width", "mc-depth"];
    const els = Object.fromEntries(ids.map((i) => [i, $(i)]));
    const dia = $("mc-diameter"), shapeSel = $("mc-shape");
    const calc = () => {
      let area = 0;
      if (shapeSel && shapeSel.value === "round") {
        const r = num(dia) / 2;
        area = Math.PI * r * r;
      } else {
        area = num(els["mc-length"]) * num(els["mc-width"]);
      }
      const cuFt = area * (num(els["mc-depth"], 3) / 12);
      $("mc-out-yards").textContent = plain(cuFt / 27, 2) + " yd³";
      $("mc-out-cuft").textContent = plain(cuFt, 1) + " ft³";
      $("mc-out-bags2").textContent = plain(Math.ceil(cuFt / 2), 0) + " bags";
      $("mc-out-bags3").textContent = plain(Math.ceil(cuFt / 3), 0) + " bags";
    };
    ids.forEach((i) => { on(els[i], "input", calc); on(els[i], "change", calc); });
    on(dia, "input", calc);
    on(shapeSel, "change", () => {
      const round = shapeSel.value === "round";
      $("mc-rect-fields").style.display = round ? "none" : "";
      $("mc-round-fields").style.display = round ? "" : "none";
      calc();
    });
    calc();
  }

  /* ---------------- Paver calculator (batch 2) ---------------- */
  const pvRoot = $("pv-tool");
  if (pvRoot) {
    const ids = ["pv-length", "pv-width", "pv-size", "pv-waste", "pv-base"];
    const els = Object.fromEntries(ids.map((i) => [i, $(i)]));
    const calc = () => {
      const area = num(els["pv-length"]) * num(els["pv-width"]);
      const needed = area * (1 + Math.max(num(els["pv-waste"], 10), 0) / 100);
      const per = num(els["pv-size"], 0.2222) || 0.2222;
      const gravelYd = (area * (num(els["pv-base"], 4) / 12)) / 27;
      const sandYd = (area * (1 / 12)) / 27;
      $("pv-out-area").textContent = plain(area, 0) + " sq ft";
      $("pv-out-count").textContent = plain(Math.ceil(needed / per), 0) + " pavers";
      $("pv-out-gravel").textContent = plain(gravelYd, 2) + " yd³";
      $("pv-out-tons").textContent = plain(gravelYd * 1.4, 1) + " tons";
      $("pv-out-sand").textContent = plain(sandYd, 2) + " yd³";
    };
    ids.forEach((i) => { on(els[i], "input", calc); on(els[i], "change", calc); });
    calc();
  }

  /* ---------------- Square footage calculator (batch 2) ---------------- */
  const sfRoot = $("sf-tool");
  if (sfRoot) {
    const rowsEl = $("sf-rows");
    const SHAPES = {
      rect: { label: "Rectangle", dims: ["Length (ft)", "Width (ft)"] },
      lshape: { label: "L-shape (two rectangles)", dims: ["Part 1 length (ft)", "Part 1 width (ft)", "Part 2 length (ft)", "Part 2 width (ft)"] },
      triangle: { label: "Triangle", dims: ["Base (ft)", "Height (ft)"] },
      circle: { label: "Circle", dims: ["Radius (ft)"] },
    };
    let areas = [
      { name: "Living room", shape: "rect", d: ["14", "18", "", ""] },
      { name: "Kitchen", shape: "lshape", d: ["12", "10", "8", "6"] },
      { name: "Round patio", shape: "circle", d: ["6", "", "", ""] },
    ];
    const areaOf = (a) => {
      const d = a.d.map((v) => parseFloat(v) || 0);
      if (a.shape === "rect") return d[0] * d[1];
      if (a.shape === "lshape") return d[0] * d[1] + d[2] * d[3];
      if (a.shape === "triangle") return (d[0] * d[1]) / 2;
      if (a.shape === "circle") return Math.PI * d[0] * d[0];
      return 0;
    };
    const renderSf = () => {
      rowsEl.innerHTML = "";
      let total = 0;
      areas.forEach((a, idx) => {
        const val = areaOf(a);
        total += val;
        const row = document.createElement("div");
        row.className = "sf-row";
        const nameIn = document.createElement("input");
        nameIn.type = "text"; nameIn.value = a.name; nameIn.placeholder = "Area name";
        nameIn.setAttribute("aria-label", "Area name");
        nameIn.addEventListener("input", () => { a.name = nameIn.value; });
        row.appendChild(nameIn);
        const sel = document.createElement("select");
        sel.setAttribute("aria-label", "Shape");
        for (const key of Object.keys(SHAPES)) {
          const opt = document.createElement("option");
          opt.value = key; opt.textContent = SHAPES[key].label;
          if (key === a.shape) opt.selected = true;
          sel.appendChild(opt);
        }
        sel.addEventListener("change", () => { a.shape = sel.value; renderSf(); });
        row.appendChild(sel);
        SHAPES[a.shape].dims.forEach((label, di) => {
          const dim = document.createElement("input");
          dim.type = "number"; dim.min = "0"; dim.step = "any";
          dim.value = a.d[di]; dim.placeholder = label;
          dim.setAttribute("aria-label", label);
          dim.addEventListener("input", () => { a.d[di] = dim.value; renderSfTotals(); });
          row.appendChild(dim);
        });
        const out = document.createElement("strong");
        out.className = "sf-area";
        out.setAttribute("data-sf-area", String(idx));
        out.textContent = plain(val, 1) + " sq ft";
        row.appendChild(out);
        const rm = document.createElement("button");
        rm.type = "button"; rm.textContent = "×"; rm.title = "Remove area";
        rm.setAttribute("aria-label", "Remove area");
        rm.addEventListener("click", () => {
          areas.splice(idx, 1);
          if (!areas.length) areas.push({ name: "", shape: "rect", d: ["", "", "", ""] });
          renderSf();
        });
        row.appendChild(rm);
        rowsEl.appendChild(row);
      });
      $("sf-out-total").textContent = plain(total, 1) + " sq ft";
      $("sf-out-count").textContent = String(areas.length) + (areas.length === 1 ? " area" : " areas");
    };
    const renderSfTotals = () => {
      let total = 0;
      areas.forEach((a, idx) => {
        const val = areaOf(a);
        total += val;
        const cell = rowsEl.querySelector(`[data-sf-area="${idx}"]`);
        if (cell) cell.textContent = plain(val, 1) + " sq ft";
      });
      $("sf-out-total").textContent = plain(total, 1) + " sq ft";
    };
    on($("sf-add"), "click", () => {
      areas.push({ name: "", shape: "rect", d: ["", "", "", ""] });
      renderSf();
    });
    renderSf();
  }

  /* ---------------- Florida lien deadline calculator (batch 2) ---------------- */
  const flRoot = $("fl-tool");
  if (flRoot) {
    const parseDate = (v) => {
      const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v || "");
      return m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])) : null;
    };
    const addDays = (d, n) => { const c = new Date(d.getTime()); c.setUTCDate(c.getUTCDate() + n); return c; };
    const addYear = (d) => { const c = new Date(d.getTime()); c.setUTCFullYear(c.getUTCFullYear() + 1); return c; };
    const fmt = (d) => d.toLocaleDateString("en-US", { timeZone: "UTC", weekday: "long", month: "long", day: "numeric", year: "numeric" });
    const rel = (d) => {
      const now = new Date();
      const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
      const days = Math.round((d.getTime() - today) / 86400000);
      if (days < 0) return `that date is ${-days} day${days === -1 ? "" : "s"} in the past`;
      if (days === 0) return "that date is today";
      return `${days} day${days === 1 ? "" : "s"} from today`;
    };
    const setOut = (outId, noteId, date, missing) => {
      $(outId).textContent = date ? fmt(date) : missing;
      $(noteId).textContent = date ? rel(date) : "";
    };
    const calc = () => {
      const first = parseDate($("fl-first").value);
      const final = parseDate($("fl-final").value);
      const recorded = parseDate($("fl-recorded").value);
      setOut("fl-out-nto", "fl-note-nto", first ? addDays(first, 45) : null, "Enter the first furnishing date");
      setOut("fl-out-claim", "fl-note-claim", final ? addDays(final, 90) : null, "Enter the final furnishing date");
      setOut("fl-out-serve", "fl-note-serve", recorded ? addDays(recorded, 15) : null, "Enter the recording date");
      setOut("fl-out-suit", "fl-note-suit", recorded ? addYear(recorded) : null, "Enter the recording date");
    };
    ["fl-first", "fl-final", "fl-recorded"].forEach((i) => { on($(i), "input", calc); on($(i), "change", calc); });
    calc();
  }

  /* ---------------- Gravel calculator (batch 3) ---------------- */
  const gvRoot = $("gv-tool");
  if (gvRoot) {
    const ids = ["gv-length", "gv-width", "gv-depth", "gv-waste", "gv-density"];
    const els = Object.fromEntries(ids.map((i) => [i, $(i)]));
    const calc = () => {
      const cuFtRaw = num(els["gv-length"]) * num(els["gv-width"]) * (num(els["gv-depth"], 4) / 12);
      const cuFt = cuFtRaw * (1 + Math.max(num(els["gv-waste"], 10), 0) / 100);
      const yards = cuFt / 27;
      const tons = yards * Math.max(num(els["gv-density"], 1.4), 0);
      $("gv-out-tons").textContent = plain(tons, 1) + " tons";
      $("gv-out-yards").textContent = plain(yards, 2) + " yd³";
      $("gv-out-cuft").textContent = plain(cuFt, 1) + " ft³";
      $("gv-out-bags").textContent = plain(Math.ceil(cuFt / 0.5), 0) + " bags";
    };
    ids.forEach((i) => { on(els[i], "input", calc); on(els[i], "change", calc); });
    calc();
  }

  /* ---------------- Drywall calculator (batch 3) ---------------- */
  const dwRoot = $("dw-tool");
  if (dwRoot) {
    const ids = ["dw-length", "dw-width", "dw-height", "dw-doors", "dw-windows", "dw-sheet"];
    const els = Object.fromEntries(ids.map((i) => [i, $(i)]));
    const ceilEl = $("dw-ceiling");
    const calc = () => {
      const L = num(els["dw-length"]), W = num(els["dw-width"]), H = num(els["dw-height"], 8);
      let area = 2 * (L + W) * H;
      if (ceilEl && ceilEl.checked) area += L * W;
      area -= num(els["dw-doors"]) * 21 + num(els["dw-windows"]) * 15;
      area = Math.max(area, 0);
      const sheet = Math.max(num(els["dw-sheet"], 32), 1);
      $("dw-out-area").textContent = plain(area, 0) + " sq ft";
      $("dw-out-sheets").textContent = plain(Math.ceil(area / sheet), 0) + " sheets";
      $("dw-out-waste").textContent = plain(Math.ceil((area * 1.1) / sheet), 0) + " sheets";
      $("dw-out-compound").textContent = plain(area / 100, 1) + " gal";
      $("dw-out-screws").textContent = plain(area / 200, 1) + " lb";
    };
    ids.forEach((i) => { on(els[i], "input", calc); on(els[i], "change", calc); });
    on(ceilEl, "change", calc);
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

    /* Optional priced options (estimate generator): a checkbox table of
       upgrades the client can take or leave. Only active on sheets that
       carry a [data-options] body — every other doc tool is untouched. */
    const optBody = root.querySelector("[data-options]");
    const blankOpt = () => ({ desc: "", price: "", on: false });
    let options = [blankOpt(), blankOpt()];

    const save = () => {
      try {
        const data = { items, fields: {} };
        if (optBody) data.options = options;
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
        if (optBody && Array.isArray(data.options) && data.options.length) options = data.options;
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
      const optSum = optBody
        ? options.reduce((s, o) => s + (o.on ? parseFloat(o.price) || 0 : 0), 0)
        : 0;
      const afterDisc = Math.max(sub + optSum - disc, 0);
      const taxAmt = afterDisc * taxPct;
      const set = (name, val) => {
        const el = root.querySelector(`[data-total="${name}"]`);
        if (el) el.textContent = money(val);
      };
      set("subtotal", sub);
      set("options", optSum);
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

    const renderOptions = () => {
      if (!optBody) return;
      optBody.innerHTML = "";
      options.forEach((o, idx) => {
        const tr = document.createElement("tr");
        const onTd = document.createElement("td");
        onTd.style.width = "44px";
        const chk = document.createElement("input");
        chk.type = "checkbox"; chk.checked = !!o.on;
        chk.setAttribute("aria-label", "Include this option");
        chk.addEventListener("change", () => { options[idx].on = chk.checked; totals(); save(); });
        onTd.appendChild(chk); tr.appendChild(onTd);
        const descTd = document.createElement("td");
        const descIn = document.createElement("input");
        descIn.type = "text"; descIn.value = o.desc; descIn.placeholder = "Optional upgrade or add-on";
        descIn.setAttribute("aria-label", "Option description");
        descIn.addEventListener("input", () => { options[idx].desc = descIn.value; save(); });
        descTd.appendChild(descIn); tr.appendChild(descTd);
        const priceTd = document.createElement("td");
        priceTd.className = "num"; priceTd.style.width = "110px";
        const priceIn = document.createElement("input");
        priceIn.type = "number"; priceIn.min = "0"; priceIn.step = "any"; priceIn.value = o.price;
        priceIn.placeholder = "0.00";
        priceIn.setAttribute("aria-label", "Option price");
        priceIn.addEventListener("input", () => { options[idx].price = priceIn.value; totals(); save(); });
        priceTd.appendChild(priceIn); tr.appendChild(priceTd);
        const rmTd = document.createElement("td");
        rmTd.className = "row-remove no-print";
        const rm = document.createElement("button");
        rm.type = "button"; rm.textContent = "×"; rm.title = "Remove option";
        rm.setAttribute("aria-label", "Remove option");
        rm.addEventListener("click", () => {
          options.splice(idx, 1);
          if (!options.length) options.push(blankOpt());
          renderOptions(); totals(); save();
        });
        rmTd.appendChild(rm); tr.appendChild(rmTd);
        optBody.appendChild(tr);
      });
    };

    load();
    render();
    renderOptions();
    totals();
    fields.forEach((f) => { on(f, "input", () => { save(); totals(); }); on(f, "change", () => { save(); totals(); }); });
    ["discount", "tax", "paid", "original"].forEach((n) => {
      const el = root.querySelector(`[data-input="${n}"]`);
      on(el, "input", totals);
    });
    on(addBtn, "click", () => { items.push(blankRow()); render(); save(); });
    const addOptBtn = root.querySelector("[data-add-option]");
    on(addOptBtn, "click", () => { options.push(blankOpt()); renderOptions(); save(); });
    const scope = root.parentElement || root;
    const printBtn = root.querySelector("[data-print]") || scope.querySelector("[data-print]");
    on(printBtn, "click", () => window.print());
    const clearBtn = root.querySelector("[data-clear]") || scope.querySelector("[data-clear]");
    on(clearBtn, "click", () => {
      try { localStorage.removeItem(storeKey); } catch (e) {}
      items = [blankRow(), blankRow(), blankRow()];
      options = [blankOpt(), blankOpt()];
      fields.forEach((f) => { f.value = ""; });
      render(); renderOptions(); totals();
    });
  });
})();
