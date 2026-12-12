// 任意の 2 記事の評価値を端末の中で計算する。
// S_k(u, v) = cos(x_u + P_k R_k x_u, x_v)、S_max = max_k S_k（論文・ポスターと同じ）。
// データは pairs/（pair_bank.py が書き出す）。文言は index.html の window.P28（日英）を使う。文書ベクトルは float16、1,000 記事ずつ。
(function () {
  "use strict";
  var P = window.P28, META = P.META, t = P.t;
  var DIM = 768, RANK = 8, K = 16, SHARD = 1000;
  var OPS_STRIDE = DIM * RANK * 2;
  var groupOf = P.groupOf;
  // 改良版はクラスタ 0（変換しない、評価値 = cos(x_u, x_v)）も評価値の最大の候補に入れる。
  var HAS0 = P.OPS[0] === 0;

  var $ = function (id) { return document.getElementById(id); };
  function el(tag, attrs, children) {
    var node = document.createElement(tag);
    if (attrs) Object.keys(attrs).forEach(function (k) {
      if (k === "text") node.textContent = attrs[k];
      else node.setAttribute(k, attrs[k]);
    });
    (children || []).forEach(function (c) { if (c != null) node.appendChild(typeof c === "string" ? document.createTextNode(c) : c); });
    return node;
  }
  function fold(s) { return s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase(); }
  // 読み込みの進み具合は index.html の fetchTracked が状態欄に出す。
  function fetchBin(name) { return P.fetchTracked("pairs/" + name); }

  // ── データ
  var titles = null, folded = null, indexOf = null, foldedIndex = null, titlesPromise = null;
  function loadTitles() {
    if (!titlesPromise) {
      titlesPromise = P.fetchTracked("pairs/titles.json", "json").then(function (list) {
        titles = list;
        folded = list.map(fold);
        indexOf = {};
        foldedIndex = {};
        list.forEach(function (t, i) { indexOf[t] = i; });
        folded.forEach(function (f, i) { if (!(f in foldedIndex)) foldedIndex[f] = i; });
      });
      titlesPromise.catch(function () { titlesPromise = null; });
    }
    return titlesPromise;
  }
  // 記事名がちょうど一致する記事（大文字・小文字とアクセントの違いは問わない）。なければ undefined。
  function exactOf(value) {
    value = value.trim();
    if (!titles || !value) return undefined;
    return indexOf[value] !== undefined ? indexOf[value] : foldedIndex[fold(value)];
  }
  var degree = null, ops = null, linkOff = null, linkTgt = null, basePromise = null;
  function loadBase() {
    if (!basePromise) {
      basePromise = Promise.all([fetchBin("ops.bin"), fetchBin("links-off.bin"), fetchBin("links-tgt.bin")]).then(function (b) {
        ops = new Float32Array(b[0]);
        linkOff = new Uint32Array(b[1]);
        linkTgt = new Uint16Array(b[2]);
        if (ops.length !== K * OPS_STRIDE) throw new Error("ops.bin size");
        // 候補の並べ替え用：各記事のリンク数（出るリンク＋受けるリンク）
        var n = linkOff.length - 1, deg = new Uint32Array(n);
        for (var i = 0; i < n; i++) deg[i] += linkOff[i + 1] - linkOff[i];
        for (var j = 0; j < linkTgt.length; j++) deg[linkTgt[j]]++;
        degree = deg;
      });
    }
    return basePromise;
  }
  var shards = {};
  function loadShard(s) {
    if (!shards[s]) {
      var name = "emb-" + (s < 10 ? "0" : "") + s + ".bin";
      shards[s] = fetchBin(name).then(function (b) { return new Uint16Array(b); });
    }
    return shards[s];
  }
  function half(h) {
    var s = (h & 0x8000) ? -1 : 1, e = (h >> 10) & 0x1f, f = h & 0x3ff;
    if (e === 0) return s * f * Math.pow(2, -24);
    if (e === 31) return f ? NaN : s * Infinity;
    return s * (1 + f / 1024) * Math.pow(2, e - 15);
  }
  function vectorOf(i) {
    var s = Math.floor(i / SHARD);
    return loadShard(s).then(function (raw) {
      var off = (i - s * SHARD) * DIM, v = new Float64Array(DIM);
      for (var d = 0; d < DIM; d++) v[d] = half(raw[off + d]);
      return v;
    });
  }
  // ── 全記事を相手にした計算（記事から探す）
  // リンク元として：y_k = x_u + P_k R_k x_u と全記事の x_v のコサイン類似度を直接計算する。
  // リンク先として：c_k(v, u) = (x_v·x_u + a_vk·(P_k^T x_u)) / (n_vk ‖x_u‖)。a_vk = R_k x_v と
  // n_vk = ‖x_v + P_k R_k x_v‖ は build.py の incoming_terms が書き出した in-a.bin・in-n.bin。
  var HALF = null, fullPromise = null, allShards = null, inA = null, inN = null;
  function halfTable() {
    if (!HALF) { HALF = new Float32Array(65536); for (var h = 0; h < 65536; h++) HALF[h] = half(h); }
    return HALF;
  }
  function loadFull() {
    if (!fullPromise) {
      // 文書ベクトルも記事名と同時に読み始める。読み込み中の表示の分母が、最初から全体の量になる。
      var first = [loadTitles(), loadBase(), fetchBin("in-a.bin"), fetchBin("in-n.bin")];
      Object.keys(P.BYTES || {}).forEach(function (n) {
        var m = /^pairs\/emb-(\d+)\.bin$/.exec(n);
        if (m) loadShard(Number(m[1]));
      });
      fullPromise = Promise.all(first).then(function (r) {
        var jobs = [];
        for (var s = 0; s * SHARD < titles.length; s++) jobs.push(loadShard(s));
        return Promise.all(jobs).then(function (sh) { return [sh, r[2], r[3]]; });
      }).then(function (r) {
        allShards = r[0];
        inA = new Float32Array(r[1]);
        inN = new Float32Array(r[2]);
        if (inN.length !== titles.length * K || inA.length !== titles.length * K * RANK) throw new Error("in-a.bin / in-n.bin size");
      });
      fullPromise.catch(function () { fullPromise = null; });
    }
    return fullPromise;
  }
  var TOP_N = 1000;
  // 記事 u を相手にした全記事の評価値（クラスタ 0 を含む最大とその番号、c_0）。指標を切り替えても再計算しない。
  var rawCache = null;
  function neighbors(u, metric, alpha) {
    if (!rawCache || rawCache.u !== u) rawCache = neighborScores(u);
    return rankNeighbors(rawCache, metric || "C", alpha);
  }
  function neighborScores(u) {
    var T = halfTable(), n = titles.length;
    var xu = new Float64Array(DIM), su = allShards[Math.floor(u / SHARD)], ou = (u % SHARD) * DIM, nu = 0;
    for (var d = 0; d < DIM; d++) { xu[d] = T[su[ou + d]]; nu += xu[d] * xu[d]; }
    nu = Math.sqrt(nu);
    var Y = new Float32Array(K * DIM), ny = new Float64Array(K), Q = new Float64Array(K * RANK), a = new Float64Array(RANK);
    for (var k = 0; k < K; k++) {
      var base = k * OPS_STRIDE, rBase = base + DIM * RANK;
      for (var j = 0; j < RANK; j++) {
        var acc = 0, r = rBase + j * DIM;
        for (var i = 0; i < DIM; i++) acc += ops[r + i] * xu[i];
        a[j] = acc;
      }
      var nq = 0;
      for (var i2 = 0; i2 < DIM; i2++) {
        var q = xu[i2], p = base + i2 * RANK;
        for (var j2 = 0; j2 < RANK; j2++) { q += ops[p + j2] * a[j2]; Q[k * RANK + j2] += ops[p + j2] * xu[i2]; }
        Y[k * DIM + i2] = q;
        nq += q * q;
      }
      ny[k] = Math.sqrt(nq);
    }
    var outS = new Float64Array(n), outK = new Int8Array(n), inS = new Float64Array(n), inK = new Int8Array(n), base = new Float64Array(n);
    var dk = new Float64Array(K);
    for (var v = 0; v < n; v++) {
      if (v === u) { outS[v] = -Infinity; inS[v] = -Infinity; continue; }
      var raw = allShards[Math.floor(v / SHARD)], off = (v % SHARD) * DIM, nv = 0, d0 = 0;
      for (var kk = 0; kk < K; kk++) dk[kk] = 0;
      for (var e = 0; e < DIM; e++) {
        var x = T[raw[off + e]];
        nv += x * x;
        d0 += x * xu[e];
        for (var k2 = 0, yo = e; k2 < K; k2++, yo += DIM) dk[k2] += x * Y[yo];
      }
      nv = Math.sqrt(nv);
      base[v] = d0 / (nu * nv);
      var bo = -Infinity, bk = 0, bi = -Infinity, bik = 0;
      if (HAS0) { bo = bi = d0 / (nu * nv); bk = bik = -1; }
      for (var k3 = 0; k3 < K; k3++) {
        var so = dk[k3] / (ny[k3] * nv);
        if (so > bo) { bo = so; bk = k3; }
        var ab = (v * K + k3) * RANK, t2 = d0;
        for (var j3 = 0; j3 < RANK; j3++) t2 += inA[ab + j3] * Q[k3 * RANK + j3];
        var si = t2 / (inN[v * K + k3] * nu);
        if (si > bi) { bi = si; bik = k3; }
      }
      outS[v] = bo; outK[v] = bk; inS[v] = bi; inK[v] = bik;
    }
    return { u: u, outS: outS, outK: outK, inS: inS, inK: inK, base: base };
  }
  // 指標で並べる。C = c_k*、S = c_k* − α c_0、P = max(0, c_k*) max(0, c_k* − c_0)。
  // S と P は最大がクラスタ 0（変換しない）の対を除き、P は正の値の対だけにする。所属（k*）は変えない。
  function rankNeighbors(raw, metric, alpha) {
    var n = titles.length, u = raw.u, base = raw.base;
    function top(S, Kb, outgoing) {
      var idx = [], val = new Float64Array(n);
      for (var v2 = 0; v2 < n; v2++) {
        if (v2 === u) continue;
        var ck = S[v2], c0 = base[v2];
        if (metric !== "C" && HAS0 && Kb[v2] === -1) continue;
        if (metric === "S") val[v2] = ck - alpha * c0;
        else if (metric === "P") { val[v2] = Math.max(0, ck) * Math.max(0, ck - c0); if (!(val[v2] > 0)) continue; }
        else val[v2] = ck;
        idx.push(v2);
      }
      idx.sort(function (x, y) { return val[y] - val[x] || x - y; });
      return idx.slice(0, TOP_N).map(function (v3, i3) {
        var src = outgoing ? u : v3, tgt = outgoing ? v3 : u;
        var status = (hasLink(src, tgt) ? 1 : 0) | (hasLink(tgt, src) ? 2 : 0);
        // -1 + 1 = クラスタ 0。行の形は index.html の一覧と同じ（順位、検索用の文字列、c_0、c_k）。
        return [Kb[v3] + 1, [titles[src], titles[tgt], val[v3], status, i3 + 1, null, HAS0 ? base[v3] : null, S[v3]]];
      });
    }
    return { out: top(raw.outS, raw.outK, true), inn: top(raw.inS, raw.inK, false) };
  }

  function hasLink(a, b) {
    var lo = linkOff[a], hi = linkOff[a + 1];
    while (lo < hi) {
      var mid = (lo + hi) >> 1;
      if (linkTgt[mid] < b) lo = mid + 1; else hi = mid;
    }
    return lo < linkOff[a + 1] && linkTgt[lo] === b;
  }

  // ── 評価値
  function scores(xu, xv) {
    var nv = 0;
    for (var d = 0; d < DIM; d++) nv += xv[d] * xv[d];
    nv = Math.sqrt(nv);
    var out = [], y = new Float64Array(RANK);
    if (HAS0) {
      var d0 = 0, nu0 = 0;
      for (var d1 = 0; d1 < DIM; d1++) { d0 += xu[d1] * xv[d1]; nu0 += xu[d1] * xu[d1]; }
      out.push(d0 / (Math.sqrt(nu0) * nv));
    }
    for (var k = 0; k < K; k++) {
      var base = k * OPS_STRIDE, rBase = base + DIM * RANK;
      for (var j = 0; j < RANK; j++) {
        var acc = 0, r = rBase + j * DIM;
        for (var i = 0; i < DIM; i++) acc += ops[r + i] * xu[i];
        y[j] = acc;
      }
      var dot = 0, nq = 0;
      for (var i2 = 0; i2 < DIM; i2++) {
        var q = xu[i2], p = base + i2 * RANK;
        for (var j2 = 0; j2 < RANK; j2++) q += ops[p + j2] * y[j2];
        dot += q * xv[i2];
        nq += q * q;
      }
      out.push(dot / (Math.sqrt(nq) * nv));
    }
    return out;
  }
  function best(list) {
    var k = 0;
    for (var i = 1; i < list.length; i++) if (list[i] > list[k]) k = i;
    return k;
  }

  // ── 記事名の入力
  var chosen = { pa: null, pb: null }, nfText = null;
  function notFound(value, hasItems) {
    nfText = t("not_found", value) + t(hasItems ? "nf_pick" : "nf_none");
    $("pair-status").textContent = nfText;
  }
  function clearNotFound() {
    if (nfText !== null && $("pair-status").textContent === nfText) $("pair-status").textContent = "";
    nfText = null;
  }
  function setupPicker(id) {
    var input = $(id), box = $(id + "-list"), items = [], active = -1, note = null;
    function close() { box.hidden = true; input.setAttribute("aria-expanded", "false"); active = -1; }
    function choose(i) {
      chosen[id] = i;
      input.value = titles[i];
      close();
      run();
    }
    function render() {
      box.textContent = "";
      items.forEach(function (i, n) {
        var li = el("li", { role: "option", id: id + "-o" + n, "aria-selected": n === active ? "true" : "false", text: titles[i] });
        li.addEventListener("mousedown", function (e) { e.preventDefault(); choose(i); });
        box.appendChild(li);
      });
      if (note && items.length) {
        var nl = el("li", { "class": "sugg-note", role: "presentation", text: note });
        nl.addEventListener("mousedown", function (e) { e.preventDefault(); });
        box.insertBefore(nl, box.firstChild);
      }
      box.hidden = items.length === 0;
      input.setAttribute("aria-expanded", items.length ? "true" : "false");
      if (active >= 0) input.setAttribute("aria-activedescendant", id + "-o" + active);
      else input.removeAttribute("aria-activedescendant");
      // 候補は件数を打ち切らないので、選択中の候補が見えるようにスクロールする。
      if (active >= 0) document.getElementById(id + "-o" + active).scrollIntoView({ block: "nearest" });
      else box.scrollTop = 0;
    }
    function suggest() {
      var q = fold(input.value.trim());
      if (titles && chosen[id] !== null && titles[chosen[id]] === input.value) return;
      chosen[id] = null;
      note = null;
      if (q.length < 2 || !titles) { items = []; render(); return; }
      var exact = exactOf(input.value);
      items = P.rankMatches(folded, q, degree);
      if (exact !== undefined && items.indexOf(exact) !== 0) items = [exact].concat(items.filter(function (x) { return x !== exact; }));
      active = -1;
      render();
      // 候補が 1 つもないときは、すぐにそう知らせる。
      if (items.length === 0) notFound(input.value.trim(), false);
    }
    // 記事名から記事を決める：一致する記事があれば選び、なければ別の記事を勝手に選ばずに知らせる。
    function commit() {
      var value = input.value.trim();
      if (!value || !titles || chosen[id] !== null) return;
      var exact = exactOf(value);
      if (exact !== undefined) choose(exact);
      else if (fold(value).length >= 2) {
        notFound(value, items.length > 0);
        // 一覧が開いていれば（Enter のとき）、一覧の先頭にも出す。
        if (!box.hidden) { note = nfText; render(); }
      }
    }
    input.addEventListener("focus", function () { loadTitles().then(suggest, showError); loadBase().catch(showError); });
    input.addEventListener("input", function () { clearNotFound(); Promise.all([loadTitles(), loadBase()]).then(suggest, showError); });
    input.addEventListener("blur", function () { setTimeout(function () { close(); commit(); }, 100); });
    input.addEventListener("keydown", function (e) {
      if (e.key === "Enter") {
        e.preventDefault();
        if (!box.hidden && active >= 0) choose(items[active]); else commit();
        return;
      }
      if (box.hidden) return;
      if (e.key === "ArrowDown") { active = Math.min(active + 1, items.length - 1); render(); e.preventDefault(); }
      else if (e.key === "ArrowUp") { active = Math.max(active - 1, 0); render(); e.preventDefault(); }
      else if (e.key === "Escape") { close(); }
    });
  }
  function showError(err) { $("pair-status").textContent = t("p_fail", err.message); }

  // ── 結果
  var runToken = 0, last = null;
  function run() {
    var a = chosen.pa, b = chosen.pb, result = $("pair-result");
    result.textContent = "";
    last = null;
    if (a === null || b === null) { $("pair-status").textContent = ""; return; }
    if (a === b) { $("pair-status").textContent = t("p_same"); return; }
    var mine = ++runToken;
    $("pair-status").textContent = t("p_calc");
    Promise.all([loadBase(), vectorOf(a), vectorOf(b)]).then(function (r) {
      if (mine !== runToken) return;
      var fwd = scores(r[1], r[2]);
      last = [a, b, fwd];
      render(a, b, fwd);
      $("pair-status").textContent = "";
    }, showError);
  }
  var opName = P.opLabel;
  // 押すとそのクラスタの上位対の一覧を開く。
  function clusterLink(o) {
    var go = el("button", { "class": "goto", type: "button", text: t("cluster_n", o) });
    go.addEventListener("click", function () { P.openCluster(o); });
    return go;
  }
  // 改良版：変換前・変換後・改善と、3 つの順位の付け方での値と上位 1,000 件への入り方。
  // 上位に入るかは、保存した一覧（記事対の厳密な順位）にこの対があるかで決める（閾値の比較はしない）。
  function metricTable(a, b, fwd, k, op) {
    var c0 = fwd[0], ck = fwd[k], alpha = META.metrics.S ? META.metrics.S.alpha : 0.5;
    var values = { C: ck, S: ck - alpha * c0, P: Math.max(0, ck) * Math.max(0, ck - c0) };
    var tbl = el("table", { "class": "mtab" });
    tbl.appendChild(el("tr", null, [el("th", { text: t("p_mh") }), el("th", { text: t("p_mv") }), el("th", { text: t("p_mt", op) })]));
    var src = titles[a], tgt = titles[b];
    P.METRICS.forEach(function (m) {
      var cell = el("td", { text: "…" });
      tbl.appendChild(el("tr", null, [el("td", { text: t("m_" + m) }), el("td", { "class": "v", text: P.f3(values[m]) }), cell]));
      if (m !== "C" && op === 0) { cell.textContent = t("p_na0"); return; }
      if (m === "P" && !(values.P > 0)) { cell.textContent = t("p_naP"); return; }
      P.load(op, m).then(function (rows) {
        for (var i = 0; i < rows.length; i++) if (rows[i][0] === src && rows[i][1] === tgt) { cell.textContent = t("p_rank_in", P.num(i + 1)); return; }
        var lastV = rows.length ? rows[rows.length - 1][2] : NaN;
        cell.textContent = m === "P" && rows.length < 1000 ? t("p_rank_all", P.num(rows.length)) : t("p_rank_out", P.f3(lastV));
      }, function (err) { cell.textContent = t("p_fail", err.message); });
    });
    return el("div", null, [
      el("table", { "class": "mtab" }, [
        el("tr", null, [el("td", { text: t("p_c0") }), el("td", { "class": "v", text: P.f3(c0) })]),
        el("tr", null, [el("td", { text: t("p_ck", op) }), el("td", { "class": "v", text: P.f3(ck) })]),
        el("tr", null, [el("td", { text: t("p_gain") }), el("td", { "class": "v", text: P.signed(ck - c0) })])
      ]),
      tbl
    ]);
  }
  function render(a, b, fwd) {
    $("pair-result").textContent = "";
    var k = best(fwd), op = P.OPS[k], g = groupOf[op], info = META.operators[op];
    var color = "var(--accent)";
    var status = (hasLink(a, b) ? 1 : 0) | (hasLink(b, a) ? 2 : 0);
    var exact = Boolean(META.metrics) && HAS0;
    var inTop = fwd[k] >= info.score_min;
    var bars = el("ol", { "class": "bars" });
    fwd.map(function (s, i) { return [s, i]; }).sort(function (x, y) { return y[0] - x[0]; }).forEach(function (pair) {
      var o = P.OPS[pair[1]], c = "var(--accent)";
      bars.appendChild(el("li", { style: "--gc:" + c, title: opName(o) }, [
        el("span", { "class": "nm" }, [clusterLink(o)]),
        el("span", null, [el("span", { "class": "bar", style: "display:block;width:" + Math.max(0, pair[0] * 100).toFixed(1) + "%" })]),
        el("span", { "class": "v", text: pair[0].toFixed(3) })
      ]));
    });
    $("pair-result").appendChild(el("div", { "class": "result" }, [
      el("div", { "class": "titles" }, [P.articleNode(titles[a]), el("span", { "class": "arrow", text: "→" }), P.articleNode(titles[b])]),
      el("div", { "class": "small", text: t("p_score") }),
      el("div", { "class": "big", text: fwd[k].toFixed(3) }),
      el("div", { "class": "best", style: "--gc:" + color }, [
        el("div", { "class": "small", text: t("p_best") }),
        el("div", { "class": "gname", text: META.groups.length > 1 ? P.gName(g) : "" }),
        el("div", { text: opName(op) }),
        exact ? null : el("div", { "class": "small", text: t(inTop ? "p_in" : "p_out", info.score_min.toFixed(3)) })
      ]),
      exact ? metricTable(a, b, fwd, k, op) : null,
      el("div", { "class": "links" }, [
        el("span", { "class": "small", text: t("p_link") }),
        P.statusChip(status)
      ]),
      el("div", { "class": "small", text: t("p_bars") }),
      bars
    ]));
  }

  window.P28Bank = {
    loadTitles: loadTitles, loadBase: loadBase, loadFull: loadFull, neighbors: neighbors,
    titles: function () { return titles; }, folded: function () { return folded; },
    degree: function () { return degree; }, indexOf: function (title) { return indexOf ? indexOf[title] : undefined; },
    exactOf: exactOf
  };
  P.onLang(function () { if (last) render(last[0], last[1], last[2], last[3]); });
  setupPicker("pa");
  setupPicker("pb");
  $("swap").addEventListener("click", function () {
    var t = chosen.pa; chosen.pa = chosen.pb; chosen.pb = t;
    var v = $("pa").value; $("pa").value = $("pb").value; $("pb").value = v;
    run();
  });
})();
