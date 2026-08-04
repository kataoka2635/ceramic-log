/* =================================================================
   Ceramic Log — PWA (vanilla JS + IndexedDB)
   陶芸作品の制作記録アプリ（簡素版 v3）
   記録項目：完成画像（複数可）／使用土／釉薬／焼成条件（酸化・還元）／タグ
================================================================= */

/* ---------------- small utils ---------------- */
function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}
function todayStr() {
  return new Date().toISOString().slice(0, 10);
}
function esc(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}
function setPath(root, pathStr, value) {
  const parts = pathStr.split(".");
  let obj = root;
  for (let i = 0; i < parts.length - 1; i++) {
    const p = parts[i];
    obj = obj[/^\d+$/.test(p) ? Number(p) : p];
  }
  const last = parts[parts.length - 1];
  obj[/^\d+$/.test(last) ? Number(last) : last] = value;
}
function splitTags(tagsStr) {
  return String(tagsStr || "")
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);
}

function emptyWork() {
  return {
    id: uid(),
    name: "", // 保存時に自動採番（0001, 0002, ...）
    images: [], // 完成画像（複数可）: [{id, dataUrl}]
    coverImageId: null, // 一覧のサムネイルに使う画像（未指定なら最初の1枚）
    clays: [{ name: "" }],
    glazes: [{ name: "" }],
    atmosphere: "酸化",
    moldingDate: todayStr(),
    completionDate: "",
    tags: "",
    memo: "",
  };
}

// 旧バージョン（画像1枚/5枚・寸法・成形法・属性・焼成詳細・乾燥メモ・釉薬レシピ付き）で
// 保存されたデータを開いた場合に、最低限表示・編集できるようにするための変換
function migrateLegacyWork(w) {
  if (!w) return w;

  // 画像：旧・単数(image)や旧v1の5枚(images配列＋null混じり)を、新・複数画像配列へ統一
  if (Array.isArray(w.images)) {
    w.images = w.images.filter((im) => im && im.dataUrl).map((im) => ({ id: im.id || uid(), dataUrl: im.dataUrl, thumbDataUrl: im.thumbDataUrl || null }));
  } else if (w.image && w.image.dataUrl) {
    w.images = [{ id: uid(), dataUrl: w.image.dataUrl }];
  } else {
    w.images = [];
  }
  delete w.image;

  // 一覧に表示する画像（表紙）：未設定、または削除済みの画像を指していた場合は先頭の画像に補正
  if (!w.coverImageId || !w.images.some((im) => im.id === w.coverImageId)) {
    w.coverImageId = w.images[0] ? w.images[0].id : null;
  }

  // 釉薬：旧・単一の釉薬レシピ(glaze.name / glaze.recipe)を、新・複数釉薬（名称のみ）へ統一
  if (!Array.isArray(w.glazes) || w.glazes.length === 0) {
    if (w.glaze && w.glaze.name) {
      w.glazes = [{ name: w.glaze.name }];
    } else {
      w.glazes = [{ name: "" }];
    }
  }
  delete w.glaze;

  // 使用土：配合比などの旧項目は無視し、名称のみ残す
  if (!Array.isArray(w.clays) || w.clays.length === 0) {
    w.clays = [{ name: "" }];
  } else {
    w.clays = w.clays.map((c) => ({ name: (c && c.name) || "" }));
  }

  if (!w.atmosphere) w.atmosphere = (w.firing && w.firing.atmosphere) || "酸化";
  if (w.tags === undefined) w.tags = "";
  if (w.memo === undefined) w.memo = "";
  return w;
}

// 画像を指定サイズ内に縮小してcanvas経由でJPEGのdataURLにする共通処理
function drawResized(img, maxDim, quality) {
  let { width, height } = img;
  if (width > height && width > maxDim) {
    height = Math.round((height * maxDim) / width);
    width = maxDim;
  } else if (height > maxDim) {
    width = Math.round((width * maxDim) / height);
    height = maxDim;
  }
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  canvas.getContext("2d").drawImage(img, 0, 0, width, height);
  return canvas.toDataURL("image/jpeg", quality);
}

// 完成画像は保存用（最大1200px）に加え、一覧・詳細画面のサムネイル表示専用に
// 小さいサイズ（最大220px）のdataURLも生成する。画像の読み込み（デコード）は1回だけ行い、
// 同じImageオブジェクトからcanvasで2種類のサイズに描き分けるだけなので、
// 読み込み自体が二重になるわけではない。サムネイルを別に持つことで、
// 画像を多数登録してもホーム画面や一覧の表示が軽くなる。
function resizeImage(file, maxDim = 1200, quality = 0.78, thumbMaxDim = 220, thumbQuality = 0.6) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = (e) => {
      const img = new Image();
      img.onload = () => {
        try {
          const dataUrl = drawResized(img, maxDim, quality);
          const thumbDataUrl = drawResized(img, thumbMaxDim, thumbQuality);
          resolve({ dataUrl, thumbDataUrl });
        } catch (err) {
          reject(err);
        }
      };
      img.onerror = reject;
      img.src = e.target.result;
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

/* ---------------- IndexedDB layer ---------------- */
const DB_NAME = "ceramiclog-db";
const STORE = "kv";
let dbPromise = null;
function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}
async function idbGet(key, fallback) {
  try {
    const db = await openDB();
    return await new Promise((resolve) => {
      const tx = db.transaction(STORE, "readonly");
      const req = tx.objectStore(STORE).get(key);
      req.onsuccess = () => resolve(req.result === undefined ? fallback : req.result);
      req.onerror = () => resolve(fallback);
    });
  } catch (e) {
    return fallback;
  }
}
async function idbSet(key, value) {
  try {
    const db = await openDB();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, "readwrite");
      tx.objectStore(STORE).put(value, key);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => reject(tx.error);
    });
  } catch (e) {
    console.error("idbSet failed", key, e);
    return false;
  }
}
async function idbDelete(key) {
  try {
    const db = await openDB();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, "readwrite");
      tx.objectStore(STORE).delete(key);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => reject(tx.error);
    });
  } catch (e) {
    console.error("idbDelete failed", key, e);
    return false;
  }
}
// 指定した接頭辞（例: "work:"）で始まるキーを、カーソルで全件洗い出す。
// works-index に載っていない「孤立データ」が残っていても取りこぼさないようにするために使う。
async function idbKeysWithPrefix(prefix) {
  try {
    const db = await openDB();
    return await new Promise((resolve) => {
      const keys = [];
      const tx = db.transaction(STORE, "readonly");
      const req = tx.objectStore(STORE).openKeyCursor();
      req.onsuccess = () => {
        const cursor = req.result;
        if (cursor) {
          if (String(cursor.key).startsWith(prefix)) keys.push(cursor.key);
          cursor.continue();
        } else {
          resolve(keys);
        }
      };
      req.onerror = () => resolve(keys);
    });
  } catch (e) {
    return [];
  }
}
// 複数の削除／書き込みを1つのIndexedDBトランザクションにまとめて実行する。
// バックアップのインポートのように「全部成功する or 全部失敗する」ことが重要な処理で使う。
// （途中で1件でも失敗すると全体がロールバックされ、新旧データが中途半端に混ざった状態を防げる）
async function idbBatch(ops) {
  const db = await openDB();
  return await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, "readwrite");
    const store = tx.objectStore(STORE);
    for (const op of ops) {
      if (op.type === "delete") store.delete(op.key);
      else store.put(op.value, op.key);
    }
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error("transaction aborted"));
  });
}

/* ---------------- toast ---------------- */
let toastTimer = null;
function toast(msg) {
  let el = document.getElementById("cl-toast");
  if (!el) {
    el = document.createElement("div");
    el.id = "cl-toast";
    el.className = "cl-toast";
    document.body.appendChild(el);
  }
  el.textContent = msg;
  el.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), 1800);
}

/* ---------------- lightbox（画像タップで拡大表示・ピンチズーム・ダウンロード対応） ---------------- */
function openLightbox(url, filename) {
  const overlay = document.createElement("div");
  overlay.className = "cl-lightbox";
  overlay.innerHTML = `
    <div class="cl-lightbox-stage">
      <img src="${url}" alt="拡大画像" draggable="false">
    </div>
    <a class="cl-lightbox-download" href="${url}" download="${esc(filename || "ceramic-log-photo.jpg")}" aria-label="この画像をダウンロード">⬇️ ダウンロード</a>
    <button type="button" class="cl-lightbox-close" aria-label="閉じる">✕</button>
  `;
  document.body.appendChild(overlay);

  const stage = overlay.querySelector(".cl-lightbox-stage");
  const img = overlay.querySelector("img");

  let scale = 1, originX = 0, originY = 0;
  let startDist = 0, startScale = 1;
  let dragging = false, dragStartX = 0, dragStartY = 0, dragOriginX = 0, dragOriginY = 0;
  let lastTap = 0;

  function applyTransform() {
    img.style.transform = `translate(${originX}px, ${originY}px) scale(${scale})`;
  }
  function clampScale(s) {
    return Math.min(Math.max(s, 1), 5);
  }
  function dist(touches) {
    const dx = touches[0].clientX - touches[1].clientX;
    const dy = touches[0].clientY - touches[1].clientY;
    return Math.sqrt(dx * dx + dy * dy);
  }

  stage.addEventListener("touchstart", (e) => {
    if (e.touches.length === 2) {
      startDist = dist(e.touches);
      startScale = scale;
    } else if (e.touches.length === 1) {
      if (scale > 1) {
        dragging = true;
        dragStartX = e.touches[0].clientX;
        dragStartY = e.touches[0].clientY;
        dragOriginX = originX;
        dragOriginY = originY;
      }
      const now = Date.now();
      if (now - lastTap < 300) {
        // ダブルタップでズームイン⇔リセットを切り替え
        scale = scale > 1 ? 1 : 2.5;
        originX = 0;
        originY = 0;
        applyTransform();
      }
      lastTap = now;
    }
  }, { passive: true });

  stage.addEventListener("touchmove", (e) => {
    if (e.touches.length === 2) {
      e.preventDefault();
      const newDist = dist(e.touches);
      if (startDist > 0) {
        scale = clampScale(startScale * (newDist / startDist));
        applyTransform();
      }
    } else if (e.touches.length === 1 && dragging) {
      e.preventDefault();
      originX = dragOriginX + (e.touches[0].clientX - dragStartX);
      originY = dragOriginY + (e.touches[0].clientY - dragStartY);
      applyTransform();
    }
  }, { passive: false });

  stage.addEventListener("touchend", (e) => {
    if (e.touches.length === 0) dragging = false;
  });

  // マウス操作（PC）：ホイールでズーム
  stage.addEventListener("wheel", (e) => {
    e.preventDefault();
    scale = clampScale(scale - e.deltaY * 0.002);
    if (scale === 1) { originX = 0; originY = 0; }
    applyTransform();
  }, { passive: false });

  // 背景（画像の外側）をタップ／クリックしたら閉じる
  overlay.addEventListener("click", (e) => {
    if (e.target === overlay || e.target === stage) overlay.remove();
  });
  overlay.querySelector(".cl-lightbox-close").addEventListener("click", () => overlay.remove());
}

/* ---------------- global app data ---------------- */
const AppData = {
  worksIndex: [],
  clayDB: [],
  glazeDB: [],
  tagDB: [],
};

async function loadAll() {
  const [idx, clays, glazes, tags] = await Promise.all([
    idbGet("works-index", []),
    idbGet("clay-db", []),
    idbGet("glaze-db", []),
    idbGet("tag-db", []),
  ]);
  AppData.worksIndex = idx;
  AppData.clayDB = clays;
  AppData.glazeDB = glazes;
  AppData.tagDB = tags;
}

/* ---------------- backup（エクスポート／インポート） ---------------- */
async function exportAllData() {
  const worksIndexRaw = await idbGet("works-index", []);
  const works = {};
  // 一覧サマリー（works-index）に載っていても、実データ（work:<id>）が
  // 何らかの理由で欠けている「孤立した行」は、そのままバックアップに含めると
  // インポート後に「一覧には出るのに開くと空」というおかしな状態を持ち込んでしまう。
  // そのため、実データが存在する行だけをエクスポート対象にする。
  const worksIndex = [];
  for (const w of worksIndexRaw) {
    const full = await idbGet(`work:${w.id}`, null);
    if (full) {
      works[w.id] = full;
      worksIndex.push(w);
    }
  }
  const clayDB = await idbGet("clay-db", []);
  const glazeDB = await idbGet("glaze-db", []);
  const tagDB = await idbGet("tag-db", []);
  const nextSerial = await idbGet("next-serial", 0);
  return {
    app: "ceramic-log",
    exportVersion: 1,
    exportedAt: new Date().toISOString(),
    worksIndex,
    works,
    clayDB,
    glazeDB,
    tagDB,
    nextSerial,
  };
}

function downloadJSON(obj, filename) {
  const blob = new Blob([JSON.stringify(obj, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function isValidBackup(obj) {
  if (!obj || typeof obj !== "object") return false;
  if (!Array.isArray(obj.worksIndex)) return false;
  if (!obj.works || typeof obj.works !== "object" || Array.isArray(obj.works)) return false;
  return true;
}

async function importAllData(obj) {
  if (!isValidBackup(obj)) throw new Error("invalid backup format");

  // works-index と works（実データ）の対応が取れている行だけを復元対象にする。
  // ファイルが手編集されていたり、書き出し元でデータが欠けていたりして
  // 「一覧の行はあるのに実データが無い／実データはあるのに一覧に出ない」といった
  // 不整合が万一あっても、それをそのまま持ち込んで「中身がおかしい」状態を作らないようにする。
  const workIds = new Set(Object.keys(obj.works || {}));
  const cleanIndex = (obj.worksIndex || []).filter((w) => w && w.id && workIds.has(w.id));
  const indexedIds = new Set(cleanIndex.map((w) => w.id));

  // 既存データの削除は、works-indexに載っている物だけでなく、
  // ストア内に実際に残っている "work:" 接頭辞のキーを全て洗い出して対象にする
  // （一覧に出ていない孤立データが残っていても確実に消すため）
  const existingWorkKeys = await idbKeysWithPrefix("work:");

  const ops = [];
  for (const key of existingWorkKeys) ops.push({ type: "delete", key });
  for (const id of workIds) {
    if (indexedIds.has(id)) ops.push({ type: "put", key: `work:${id}`, value: obj.works[id] });
  }
  ops.push({ type: "put", key: "works-index", value: cleanIndex });
  ops.push({ type: "put", key: "clay-db", value: Array.isArray(obj.clayDB) ? obj.clayDB : [] });
  ops.push({ type: "put", key: "glaze-db", value: Array.isArray(obj.glazeDB) ? obj.glazeDB : [] });
  ops.push({ type: "put", key: "tag-db", value: Array.isArray(obj.tagDB) ? obj.tagDB : [] });
  ops.push({ type: "put", key: "next-serial", value: typeof obj.nextSerial === "number" ? obj.nextSerial : 0 });

  // 削除・書き込みを1つのトランザクションにまとめて実行する。
  // 従来は1件ずつ別々のトランザクションで削除・書き込みしていたため、
  // 途中でエラーが起きたりアプリがバックグラウンドに回されたりすると
  // 「旧データの一部だけ消えて、新データの一部だけ書き込まれた」中途半端な状態になり得た。
  // 1トランザクションにまとめることで、全件成功 or 全件失敗（ロールバック）のどちらかになる。
  await idbBatch(ops);
}

async function getStoredSerial() {
  // "next-serial"：これまでに実際に使った最大の通し番号（永続・削除しても減らない）
  const stored = await idbGet("next-serial", null);
  if (stored != null) return stored;
  // 初回のみ：既存作品の最大番号から開始し、以後ぶれないよう即座に確定させる
  let maxNum = 0;
  for (const w of AppData.worksIndex) {
    const m = /^(\d+)$/.exec((w.name || "").trim());
    if (m) maxNum = Math.max(maxNum, parseInt(m[1], 10));
  }
  await idbSet("next-serial", maxNum);
  return maxNum;
}
async function nextWorkName() {
  // 表示用の「次の番号」。この時点ではまだ番号を消費しない（保存して初めて確定する）
  const n = await getStoredSerial();
  return String(n + 1).padStart(4, "0");
}
async function commitSerial(name) {
  // 実際に保存された番号を、二度と再利用されないよう記録する
  const m = /^(\d+)$/.exec(String(name || "").trim());
  if (!m) return;
  const num = parseInt(m[1], 10);
  const current = await getStoredSerial();
  if (num > current) await idbSet("next-serial", num);
}

/* ---------------- router ---------------- */
const app = document.getElementById("app");
let activeCleanup = null;

function navigate(hash) {
  if (location.hash === "#" + hash) {
    renderFromHash();
  } else {
    location.hash = hash;
  }
}

async function renderFromHash() {
  if (activeCleanup) {
    try { activeCleanup(); } catch (e) { /* ignore */ }
    activeCleanup = null;
  }
  const raw = location.hash.slice(1) || "home";
  const [name, id] = raw.split("/");
  window.scrollTo(0, 0);
  app.innerHTML = '<div class="cl-screen cl-loading">読み込み中…</div>';
  if (name === "detail") {
    await renderDetail(id);
  } else if (name === "materials") {
    renderMaterials();
  } else if (name === "backup") {
    renderBackup();
  } else {
    renderHome();
  }
}
window.addEventListener("hashchange", renderFromHash);

/* ================= HOME SCREEN ================= */
function renderHome() {
  let query = "";
  let sortDesc = true; // true: 番号の大きい順（新しい順）／false: 番号の小さい順（古い順）
  // 表示モード："list"＝従来の詳細一覧／"grid"＝サムネイルだけの一覧。前回選んだ表示を端末に記憶する
  let viewMode = localStorage.getItem("cl-view-mode") === "grid" ? "grid" : "list";

  function computeFiltered() {
    return AppData.worksIndex
      .filter((w) => {
        if (!query.trim()) return true;
        const q = query.toLowerCase();
        const hay = [w.name, w.tags, w.clayNames, w.glazeNames, w.atmosphere]
          .filter(Boolean).join(" ").toLowerCase();
        return hay.includes(q);
      })
      .sort((a, b) => {
        const na = parseInt(a.name, 10) || 0;
        const nb = parseInt(b.name, 10) || 0;
        return sortDesc ? nb - na : na - nb;
      });
  }

  function sortLabel() {
    return sortDesc ? "🔽 番号: 新しい順" : "🔼 番号: 古い順";
  }

  function viewLabel() {
    return viewMode === "grid" ? "📋 詳細一覧表示" : "🖼️ サムネイル表示";
  }

  function metaLine(w) {
    const parts = [];
    if (w.tags) parts.push(`🏷️ ${esc(w.tags)}`);
    if (w.clayNames) parts.push(`土: ${esc(w.clayNames)}`);
    if (w.glazeNames) parts.push(`釉薬: ${esc(w.glazeNames)}`);
    if (w.atmosphere) parts.push(esc(w.atmosphere));
    return parts.length ? parts.join(" ・ ") : "（詳細未入力）";
  }

  function renderList() {
    const filtered = computeFiltered();
    const listEl = app.querySelector("#cl-list");
    listEl.classList.toggle("cl-thumb-grid", viewMode === "grid");
    if (filtered.length === 0) {
      listEl.innerHTML = `<div class="cl-empty">まだ作品がありません。「新規作成」から最初の記録を作りましょう。</div>`;
      return;
    }
    if (viewMode === "grid") {
      listEl.innerHTML = filtered.map((w) => `
        <button type="button" class="cl-thumb-grid-item" data-action="open-work" data-id="${esc(w.id)}" aria-label="${esc(w.name || "無題")}の詳細を開く">
          <span class="cl-thumb-grid-img">
            ${w.thumbnail ? `<img src="${w.thumbnail}" alt="">` : `<svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="var(--ink-soft)" stroke-width="1.4"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="M21 15l-5-5L5 21"/></svg>`}
          </span>
          <span class="cl-thumb-grid-num cl-mono">${esc(w.name || "（無題）")}</span>
        </button>
      `).join("");
      return;
    }
    listEl.innerHTML = filtered.map((w) => `
      <div class="cl-row cl-row-lg">
        <button class="cl-thumb cl-thumb-lg" data-action="open-work" data-id="${esc(w.id)}" aria-label="${esc(w.name || "無題")}の詳細を開く">
          ${w.thumbnail ? `<img src="${w.thumbnail}" alt="">` : `<svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="var(--ink-soft)" stroke-width="1.4"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="M21 15l-5-5L5 21"/></svg>`}
        </button>
        <button class="cl-row-info" data-action="open-work" data-id="${esc(w.id)}">
          <div class="cl-row-top">
            <span class="cl-row-name cl-mono">${esc(w.name || "（無題）")}</span>
          </div>
          <div class="cl-row-dates cl-mono">成形 ${esc(w.moldingDate || "—")} ・ 完成 ${esc(w.completionDate || "—")}</div>
          <div class="cl-row-meta">${metaLine(w)}</div>
        </button>
      </div>
    `).join("");
  }

  app.innerHTML = `
    <div class="cl-screen">
      <header class="cl-home-header">
        <h1 class="cl-app-title">Ceramic Log</h1>
        <div class="cl-home-actions">
          <button class="cl-btn cl-btn-ghost" data-action="go-materials">📚 材料DB</button>
          <button class="cl-btn cl-btn-ghost" data-action="go-backup">💾 バックアップ</button>
          <button class="cl-btn cl-btn-primary" data-action="new-work">＋ 新規作成</button>
        </div>
      </header>

      <div class="cl-search-row">
        <span aria-hidden="true">🔍</span>
        <input class="cl-search-input" id="cl-search" placeholder="番号・タグ・材料で検索" />
      </div>
      <div class="cl-sort-row">
        <button type="button" class="cl-btn cl-btn-ghost cl-btn-sm" id="view-toggle" data-action="toggle-view">${viewLabel()}</button>
        <button type="button" class="cl-btn cl-btn-ghost cl-btn-sm" id="sort-toggle" data-action="toggle-sort">${sortLabel()}</button>
      </div>

      <div class="cl-list" id="cl-list"></div>
    </div>
  `;

  renderList();

  app.querySelector("#cl-search").addEventListener("input", (e) => {
    query = e.target.value;
    renderList();
  });
  app.addEventListener("click", homeClickHandler);
  activeCleanup = () => app.removeEventListener("click", homeClickHandler);

  function homeClickHandler(e) {
    const btn = e.target.closest("[data-action]");
    if (!btn) return;
    const action = btn.dataset.action;
    if (action === "new-work") navigate("detail/new");
    else if (action === "open-work") navigate("detail/" + btn.dataset.id);
    else if (action === "go-materials") navigate("materials");
    else if (action === "go-backup") navigate("backup");
    else if (action === "toggle-sort") {
      sortDesc = !sortDesc;
      btn.textContent = sortLabel();
      renderList();
    } else if (action === "toggle-view") {
      viewMode = viewMode === "grid" ? "list" : "grid";
      localStorage.setItem("cl-view-mode", viewMode);
      btn.textContent = viewLabel();
      renderList();
    }
  }
}

/* ================= WORK DETAIL SCREEN ================= */
async function renderDetail(workId) {
  let work;
  let saving = false;
  if (workId === "new") {
    work = emptyWork();
    work.name = await nextWorkName();
  } else {
    work = migrateLegacyWork(await idbGet(`work:${workId}`, null)) || emptyWork();
  }

  function imageThumbHtml(im, i) {
    const isCover = work.coverImageId === im.id;
    return `
      <div class="cl-image-slot" data-image-index="${i}">
        <button type="button" class="cl-image-drop ${isCover ? "cl-image-cover" : ""}" data-action="view-image" data-index="${i}" aria-label="画像${i + 1}を拡大表示">
          <img src="${im.thumbDataUrl || im.dataUrl}" alt="完成画像${i + 1}">
          ${isCover ? `<span class="cl-cover-badge">⭐ 一覧</span>` : ""}
        </button>
        <div class="cl-image-slot-actions">
          ${isCover
            ? `<span class="cl-image-label">⭐ 一覧に表示中</span>`
            : `<button type="button" class="cl-icon-btn" data-action="set-cover" data-index="${i}" aria-label="この画像を一覧に表示する">☆ 一覧に表示</button>`}
          <button type="button" class="cl-icon-btn" data-action="remove-image" data-index="${i}" aria-label="この画像を削除">🗑️ 削除</button>
        </div>
      </div>`;
  }
  function clayRowHtml(c, i) {
    return `
      <div class="cl-inline-row" data-clay-row="${i}">
        <input class="cl-input" list="clay-names" placeholder="土の名称" data-path="clays.${i}.name" value="${esc(c.name)}" />
        <button class="cl-icon-btn" data-action="remove-clay-row" data-index="${i}" aria-label="削除">✕</button>
      </div>`;
  }
  function glazeRowHtml(g, i) {
    return `
      <div class="cl-inline-row" data-glaze-row="${i}">
        <input class="cl-input" list="glaze-names" placeholder="釉薬名" data-path="glazes.${i}.name" value="${esc(g.name)}" />
        <button class="cl-icon-btn" data-action="remove-glaze-row" data-index="${i}" aria-label="削除">✕</button>
      </div>`;
  }

  app.innerHTML = `
    <div class="cl-screen">
      <header class="cl-detail-header">
        <button class="cl-btn cl-btn-ghost" data-action="back">← 一覧へ</button>
        <div class="cl-btn-row" style="margin:0;">
          ${workId !== "new" ? `<button class="cl-btn cl-btn-ghost" data-action="delete-work" aria-label="この作品を削除">🗑️ 削除</button>` : ""}
          <button class="cl-btn cl-btn-primary" data-action="save" id="save-btn-top">💾 保存</button>
        </div>
      </header>

      <div class="cl-title-input cl-mono" id="work-name-display">${esc(work.name)}</div>

      <div class="cl-card">
        <div class="cl-card-head">📅 基本情報</div>
        <div class="cl-card-body">
          <label class="cl-field">
            <span class="cl-field-label">成形日</span>
            <input type="date" class="cl-input" id="molding-date-input" data-path="moldingDate" value="${esc(work.moldingDate)}" />
            <span class="cl-field-hint">記録用（一覧の並び順は作品番号）</span>
          </label>
          <label class="cl-field">
            <span class="cl-field-label">完成日</span>
            <input type="date" class="cl-input" id="completion-date-input" data-path="completionDate" value="${esc(work.completionDate)}" min="${esc(work.moldingDate)}" />
            <span class="cl-field-hint">写真を撮った日を自動セット・手修正可</span>
          </label>
          <div class="cl-field-hint" id="date-order-warning" style="display:none; color:var(--fire);">⚠️ 完成日は成形日より後の日付にしてください</div>
          <label class="cl-field"><span class="cl-field-label">タグ（検索用・カンマ区切り）</span>
            <input class="cl-input" list="tag-names" data-path="tags" value="${esc(work.tags)}" placeholder="例: 個展用, 試作, 冬釉" />
          </label>
          <datalist id="tag-names">
            ${AppData.tagDB.map((t) => `<option value="${esc(t.name)}">`).join("")}
          </datalist>
        </div>
      </div>

      <div class="cl-card">
        <div class="cl-card-head">📷 完成画像</div>
        <div class="cl-card-body">
          <div class="cl-image-grid" id="image-grid">${work.images.map(imageThumbHtml).join("")}</div>
          <div class="cl-btn-row">
            <button type="button" class="cl-btn cl-btn-ghost cl-btn-sm" data-action="add-image-camera">📷 撮影する</button>
            <button type="button" class="cl-btn cl-btn-ghost cl-btn-sm" data-action="add-image-gallery">🖼️ ギャラリーから選択</button>
          </div>
          <input type="file" accept="image/*" capture="environment" hidden id="image-input-camera" />
          <input type="file" accept="image/*" hidden id="image-input-gallery" />
        </div>
      </div>

      <div class="cl-card">
        <div class="cl-card-head">📚 使用土</div>
        <div class="cl-card-body">
          <div id="clay-list">${work.clays.map(clayRowHtml).join("")}</div>
          <datalist id="clay-names">
            ${AppData.clayDB.map((c) => `<option value="${esc(c.name)}">`).join("")}
          </datalist>
          <button class="cl-btn cl-btn-ghost cl-btn-sm" data-action="add-clay-row">＋ 土を追加</button>
        </div>
      </div>

      <div class="cl-card">
        <div class="cl-card-head">💧 釉薬</div>
        <div class="cl-card-body">
          <div id="glaze-list">${work.glazes.map(glazeRowHtml).join("")}</div>
          <datalist id="glaze-names">
            ${AppData.glazeDB.map((g) => `<option value="${esc(g.name)}">`).join("")}
          </datalist>
          <button class="cl-btn cl-btn-ghost cl-btn-sm" data-action="add-glaze-row">＋ 釉薬を追加</button>
        </div>
      </div>

      <div class="cl-card">
        <div class="cl-card-head" style="color:var(--fire)">🔥 焼成条件</div>
        <div class="cl-card-body">
          <div class="cl-chip-row" id="atmosphere-chips">
            ${["酸化", "還元"].map((a) => `<button type="button" class="cl-chip ${work.atmosphere === a ? "cl-chip-active" : ""}" data-action="set-atmosphere" data-value="${a}">${a}</button>`).join("")}
          </div>
        </div>
      </div>

      <div class="cl-card">
        <div class="cl-card-head">メモ</div>
        <div class="cl-card-body">
          <textarea class="cl-textarea" rows="3" data-path="memo" placeholder="気づいたことを自由に記録">${esc(work.memo)}</textarea>
        </div>
      </div>

      <div class="cl-save-bar">
        <button class="cl-btn cl-btn-primary cl-btn-wide" data-action="save" id="save-btn-bottom">💾 保存して一覧へ戻る</button>
      </div>
    </div>
  `;

  /* ---- event wiring (delegated) ---- */
  app.addEventListener("input", onInput);
  app.addEventListener("change", onChange);
  app.addEventListener("click", onClick);
  activeCleanup = cleanup;
  syncDateOrder(null); // 既存データを開いた時点で日付が逆転していないか確認

  function onInput(e) {
    const el = e.target;
    if (el.dataset && el.dataset.path) {
      setPath(work, el.dataset.path, el.value);
    }
    if (el.id === "molding-date-input" || el.id === "completion-date-input") {
      syncDateOrder(el.id);
    }
  }

  function syncDateOrder(changedId) {
    const completionInput = document.getElementById("completion-date-input");
    if (!completionInput) return;

    // 完成日ピッカーが「成形日より前」を選べないよう min を追従させる
    if (work.moldingDate) completionInput.min = work.moldingDate;
    else completionInput.removeAttribute("min");

    // 成形日を変更したことで既存の完成日が逆転した場合は、完成日を成形日に合わせて繰り上げる
    if (changedId === "molding-date-input" && work.moldingDate && work.completionDate && work.completionDate < work.moldingDate) {
      work.completionDate = work.moldingDate;
      completionInput.value = work.completionDate;
    }

    const warningEl = document.getElementById("date-order-warning");
    const isInverted = work.moldingDate && work.completionDate && work.completionDate < work.moldingDate;
    if (warningEl) warningEl.style.display = isInverted ? "block" : "none";
  }
  function onChange(e) {
    const el = e.target;
    if (el.id === "image-input-camera" || el.id === "image-input-gallery") {
      const file = el.files && el.files[0];
      if (file) handleImageUpload(file);
      el.value = ""; // 同じ画像の再選択を可能にする
    }
  }
  function onClick(e) {
    const btn = e.target.closest("[data-action]");
    if (!btn) return;
    const action = btn.dataset.action;
    if (action === "back") { navigate("home"); return; }
    if (action === "save") { doSave(); return; }
    if (action === "delete-work") { doDelete(); return; }
    if (action === "set-atmosphere") {
      work.atmosphere = btn.dataset.value;
      btn.parentElement.querySelectorAll(".cl-chip").forEach((c) => c.classList.toggle("cl-chip-active", c === btn));
      return;
    }
    if (action === "add-image-camera") { document.getElementById("image-input-camera").click(); return; }
    if (action === "add-image-gallery") { document.getElementById("image-input-gallery").click(); return; }
    if (action === "view-image") {
      const idx = Number(btn.dataset.index);
      const im = work.images[idx];
      if (im) openLightbox(im.dataUrl, `ceramic-log-${work.name || "photo"}-${idx + 1}.jpg`);
      return;
    }
    if (action === "set-cover") {
      const idx = Number(btn.dataset.index);
      const im = work.images[idx];
      if (im) {
        work.coverImageId = im.id;
        renderImageGrid();
      }
      return;
    }
    if (action === "remove-image") {
      const idx = Number(btn.dataset.index);
      const removed = work.images[idx];
      work.images.splice(idx, 1);
      if (removed && work.coverImageId === removed.id) {
        work.coverImageId = work.images[0] ? work.images[0].id : null;
      }
      renderImageGrid();
      return;
    }
    if (action === "add-clay-row") {
      work.clays.push({ name: "" });
      document.getElementById("clay-list").innerHTML = work.clays.map(clayRowHtml).join("");
      return;
    }
    if (action === "remove-clay-row") {
      work.clays.splice(Number(btn.dataset.index), 1);
      document.getElementById("clay-list").innerHTML = work.clays.map(clayRowHtml).join("");
      return;
    }
    if (action === "add-glaze-row") {
      work.glazes.push({ name: "" });
      document.getElementById("glaze-list").innerHTML = work.glazes.map(glazeRowHtml).join("");
      return;
    }
    if (action === "remove-glaze-row") {
      work.glazes.splice(Number(btn.dataset.index), 1);
      document.getElementById("glaze-list").innerHTML = work.glazes.map(glazeRowHtml).join("");
      return;
    }
  }

  function renderImageGrid() {
    document.getElementById("image-grid").innerHTML = work.images.map(imageThumbHtml).join("");
  }

  async function handleImageUpload(file) {
    const { dataUrl, thumbDataUrl } = await resizeImage(file);
    const newImage = { id: uid(), dataUrl, thumbDataUrl };
    work.images.push(newImage);
    if (!work.coverImageId) work.coverImageId = newImage.id; // 最初の1枚は自動的に一覧表示用にする
    if (!work.completionDate) {
      work.completionDate = todayStr();
      const dateInput = document.getElementById("completion-date-input");
      if (dateInput) dateInput.value = work.completionDate;
      syncDateOrder(null);
    }
    renderImageGrid();
  }

  async function addNewClayToDB(c) {
    if (!c.name) return;
    if (AppData.clayDB.some((x) => x.name === c.name)) return;
    const entry = { id: uid(), name: c.name };
    AppData.clayDB = [...AppData.clayDB, entry];
    await idbSet("clay-db", AppData.clayDB);
  }
  async function addNewGlazeToDB(g) {
    if (!g.name) return;
    if (AppData.glazeDB.some((x) => x.name === g.name)) return;
    const entry = { id: uid(), name: g.name };
    AppData.glazeDB = [...AppData.glazeDB, entry];
    await idbSet("glaze-db", AppData.glazeDB);
  }
  async function addNewTagsToDB() {
    const names = splitTags(work.tags);
    let changed = false;
    for (const name of names) {
      if (!AppData.tagDB.some((t) => t.name === name)) {
        AppData.tagDB = [...AppData.tagDB, { id: uid(), name }];
        changed = true;
      }
    }
    if (changed) await idbSet("tag-db", AppData.tagDB);
  }

  async function doSave() {
    if (saving) return;
    if (work.moldingDate && work.completionDate && work.completionDate < work.moldingDate) {
      toast("完成日は成形日より後の日付にしてください");
      return;
    }
    saving = true;
    ["save-btn-top", "save-btn-bottom"].forEach((id) => {
      const b = document.getElementById(id);
      if (b) { b.disabled = true; b.textContent = "保存中…"; }
    });

    await idbSet(`work:${work.id}`, work);
    const index = await idbGet("works-index", []);
    const coverImg = work.images.find((im) => im.id === work.coverImageId) || work.images[0] || null;
    const summary = {
      id: work.id,
      name: work.name,
      moldingDate: work.moldingDate,
      completionDate: work.completionDate,
      thumbnail: coverImg ? (coverImg.thumbDataUrl || coverImg.dataUrl) : null,
      tags: work.tags,
      clayNames: work.clays.map((c) => c.name).filter(Boolean).join(" "),
      glazeNames: work.glazes.map((g) => g.name).filter(Boolean).join(" "),
      atmosphere: work.atmosphere,
    };
    const others = index.filter((w) => w.id !== work.id);
    const newIndex = [...others, summary];
    await idbSet("works-index", newIndex);
    AppData.worksIndex = newIndex;
    await commitSerial(work.name);

    for (const g of work.glazes) await addNewGlazeToDB(g);
    for (const c of work.clays) await addNewClayToDB(c);
    await addNewTagsToDB();

    saving = false;
    toast("保存しました");
    navigate("home");
  }

  async function doDelete() {
    if (saving) return;
    const ok = window.confirm(`「${work.name}」を削除します。削除後は後続の作品番号を1つずつ繰り上げます。元に戻せません。よろしいですか？`);
    if (!ok) return;

    const deletedNum = parseInt(work.name, 10);
    await idbDelete(`work:${work.id}`);
    let index = await idbGet("works-index", []);
    index = index.filter((w) => w.id !== work.id);

    if (!Number.isNaN(deletedNum)) {
      // 削除した番号より後ろ（大きい番号）の作品を、1つずつ繰り上げる
      const toShift = index
        .filter((w) => {
          const n = parseInt(w.name, 10);
          return !Number.isNaN(n) && n > deletedNum;
        })
        .sort((a, b) => parseInt(a.name, 10) - parseInt(b.name, 10));

      for (const w of toShift) {
        const newName = String(parseInt(w.name, 10) - 1).padStart(4, "0");
        const fullWork = await idbGet(`work:${w.id}`, null);
        if (fullWork) {
          fullWork.name = newName;
          await idbSet(`work:${w.id}`, fullWork);
        }
        w.name = newName; // works-index側のサマリーも更新
      }
    }

    await idbSet("works-index", index);
    AppData.worksIndex = index;

    // 番号を詰めたので、次の新規作成番号（永続カウンター）も現在の最大値に合わせ直す
    let maxNum = 0;
    for (const w of index) {
      const n = parseInt(w.name, 10);
      if (!Number.isNaN(n)) maxNum = Math.max(maxNum, n);
    }
    await idbSet("next-serial", maxNum);

    toast("削除して番号を詰めました");
    navigate("home");
  }

  function cleanup() {
    app.removeEventListener("input", onInput);
    app.removeEventListener("change", onChange);
    app.removeEventListener("click", onClick);
  }
}

/* ================= MATERIALS SCREEN ================= */
function renderMaterials() {
  let tab = "clay";

  function clayCardHtml(c) {
    return `
      <div class="cl-card" data-clay-id="${esc(c.id)}">
        <div class="cl-db-row-head">
          <input class="cl-input cl-title-sm" data-field="name" value="${esc(c.name)}" />
          <button class="cl-icon-btn" data-action="remove-clay">🗑️</button>
        </div>
      </div>`;
  }
  function glazeCardHtml(g) {
    return `
      <div class="cl-card" data-glaze-id="${esc(g.id)}">
        <div class="cl-db-row-head">
          <input class="cl-input cl-title-sm" data-field="name" value="${esc(g.name)}" />
          <button class="cl-icon-btn" data-action="remove-glaze">🗑️</button>
        </div>
      </div>`;
  }
  function tagChipHtml(t) {
    return `
      <span class="cl-linked-chip" data-tag-id="${esc(t.id)}">
        ${esc(t.name)}
        <button type="button" class="cl-icon-btn" data-action="remove-tag" aria-label="削除">✕</button>
      </span>`;
  }

  function renderTabBody() {
    const body = app.querySelector("#materials-body");
    if (tab === "clay") {
      body.innerHTML = AppData.clayDB.map(clayCardHtml).join("") +
        `<button class="cl-btn cl-btn-ghost" data-action="add-clay">＋ 土を追加</button>`;
    } else if (tab === "glaze") {
      body.innerHTML = AppData.glazeDB.map(glazeCardHtml).join("") +
        `<button class="cl-btn cl-btn-ghost" data-action="add-glaze">＋ 釉薬を追加</button>`;
    } else {
      body.innerHTML = `<div class="cl-chip-row" style="margin-bottom:12px;">${AppData.tagDB.map(tagChipHtml).join("")}</div>` +
        `<button class="cl-btn cl-btn-ghost" data-action="add-tag">＋ タグを追加</button>`;
    }
  }

  app.innerHTML = `
    <div class="cl-screen">
      <header class="cl-detail-header">
        <button class="cl-btn cl-btn-ghost" data-action="back">← 一覧へ</button>
        <h2 class="cl-section-title">材料データベース</h2>
        <span></span>
      </header>
      <div class="cl-chip-row" style="margin-bottom:12px;" id="materials-tabs">
        <button type="button" class="cl-chip cl-chip-active" data-tab="clay">土</button>
        <button type="button" class="cl-chip" data-tab="glaze">釉薬</button>
        <button type="button" class="cl-chip" data-tab="tag">タグ</button>
      </div>
      <div id="materials-body"></div>
    </div>
  `;
  renderTabBody();

  app.querySelector("#materials-tabs").addEventListener("click", (e) => {
    const b = e.target.closest("[data-tab]");
    if (!b) return;
    tab = b.dataset.tab;
    app.querySelectorAll("#materials-tabs .cl-chip").forEach((c) => c.classList.toggle("cl-chip-active", c === b));
    renderTabBody();
  });

  app.addEventListener("click", onClick);
  app.addEventListener("change", onFieldChange);
  activeCleanup = cleanup;

  function onFieldChange(e) {
    const el = e.target;
    if (!el.dataset || !el.dataset.field) return;
    const clayCard = el.closest("[data-clay-id]");
    const glazeCard = el.closest("[data-glaze-id]");
    if (clayCard) {
      const id = clayCard.dataset.clayId;
      AppData.clayDB = AppData.clayDB.map((c) => c.id === id ? { ...c, [el.dataset.field]: el.value } : c);
      idbSet("clay-db", AppData.clayDB);
    } else if (glazeCard) {
      const id = glazeCard.dataset.glazeId;
      AppData.glazeDB = AppData.glazeDB.map((g) => g.id === id ? { ...g, [el.dataset.field]: el.value } : g);
      idbSet("glaze-db", AppData.glazeDB);
    }
  }

  async function onClick(e) {
    const btn = e.target.closest("[data-action]");
    if (!btn) return;
    const action = btn.dataset.action;
    if (action === "back") { navigate("home"); return; }
    if (action === "add-clay") {
      const name = window.prompt("土の名称");
      if (!name) return;
      AppData.clayDB = [...AppData.clayDB, { id: uid(), name }];
      await idbSet("clay-db", AppData.clayDB);
      renderTabBody();
      return;
    }
    if (action === "remove-clay") {
      const id = btn.closest("[data-clay-id]").dataset.clayId;
      AppData.clayDB = AppData.clayDB.filter((c) => c.id !== id);
      await idbSet("clay-db", AppData.clayDB);
      renderTabBody();
      return;
    }
    if (action === "add-glaze") {
      const name = window.prompt("釉薬の名称");
      if (!name) return;
      AppData.glazeDB = [...AppData.glazeDB, { id: uid(), name }];
      await idbSet("glaze-db", AppData.glazeDB);
      renderTabBody();
      return;
    }
    if (action === "remove-glaze") {
      const id = btn.closest("[data-glaze-id]").dataset.glazeId;
      AppData.glazeDB = AppData.glazeDB.filter((g) => g.id !== id);
      await idbSet("glaze-db", AppData.glazeDB);
      renderTabBody();
      return;
    }
    if (action === "add-tag") {
      const name = window.prompt("タグ名");
      if (!name) return;
      if (AppData.tagDB.some((t) => t.name === name.trim())) { renderTabBody(); return; }
      AppData.tagDB = [...AppData.tagDB, { id: uid(), name: name.trim() }];
      await idbSet("tag-db", AppData.tagDB);
      renderTabBody();
      return;
    }
    if (action === "remove-tag") {
      const id = btn.closest("[data-tag-id]").dataset.tagId;
      AppData.tagDB = AppData.tagDB.filter((t) => t.id !== id);
      await idbSet("tag-db", AppData.tagDB);
      renderTabBody();
      return;
    }
  }

  function cleanup() {
    app.removeEventListener("click", onClick);
    app.removeEventListener("change", onFieldChange);
  }
}

/* ================= BACKUP SCREEN（エクスポート／インポート） ================= */
function renderBackup() {
  app.innerHTML = `
    <div class="cl-screen">
      <header class="cl-detail-header">
        <button class="cl-btn cl-btn-ghost" data-action="back">← 一覧へ</button>
        <h2 class="cl-section-title">バックアップ</h2>
        <span></span>
      </header>

      <div class="cl-card">
        <div class="cl-card-head">📤 エクスポート</div>
        <div class="cl-card-body">
          <p class="cl-help-text">すべての作品記録・画像・材料DB・タグDBを1つのファイルに書き出します。機種変更やブラウザデータ消去に備えて、時々保存しておくことをおすすめします。</p>
          <button class="cl-btn cl-btn-primary" data-action="export-data">📤 全データをエクスポート</button>
        </div>
      </div>

      <div class="cl-card">
        <div class="cl-card-head" style="color:var(--fire)">📥 インポート</div>
        <div class="cl-card-body">
          <p class="cl-help-text">⚠️ バックアップファイルを読み込むと、この端末に今あるデータはすべて削除され、ファイルの内容に置き換わります。元に戻せません。</p>
          <button class="cl-btn cl-btn-ghost" data-action="import-data">📥 バックアップファイルを選択して復元</button>
          <input type="file" accept="application/json,.json" hidden id="import-file-input" />
        </div>
      </div>
    </div>
  `;

  app.addEventListener("click", onClick);
  app.addEventListener("change", onFileChange);
  activeCleanup = cleanup;

  async function onClick(e) {
    const btn = e.target.closest("[data-action]");
    if (!btn) return;
    const action = btn.dataset.action;
    if (action === "back") { navigate("home"); return; }
    if (action === "export-data") {
      btn.disabled = true;
      const label = btn.textContent;
      btn.textContent = "書き出し中…";
      try {
        const data = await exportAllData();
        const stamp = todayStr().replace(/-/g, "");
        downloadJSON(data, `ceramic-log-backup-${stamp}.json`);
        toast("エクスポートしました");
      } catch (err) {
        console.error("export failed", err);
        toast("エクスポートに失敗しました");
      }
      btn.disabled = false;
      btn.textContent = label;
      return;
    }
    if (action === "import-data") {
      document.getElementById("import-file-input").click();
      return;
    }
  }

  function onFileChange(e) {
    const el = e.target;
    if (el.id !== "import-file-input") return;
    const file = el.files && el.files[0];
    el.value = ""; // 同じファイルの再選択を可能にする
    if (!file) return;

    const reader = new FileReader();
    reader.onload = async () => {
      let parsed;
      try {
        parsed = JSON.parse(reader.result);
      } catch (err) {
        toast("ファイルを読み込めませんでした（JSON形式ではありません）");
        return;
      }
      if (!isValidBackup(parsed)) {
        toast("バックアップファイルの形式が正しくありません");
        return;
      }
      const ok = window.confirm("この端末の現在のデータはすべて削除され、選択したファイルの内容に置き換わります。元に戻せません。よろしいですか？");
      if (!ok) return;
      try {
        await importAllData(parsed);
        await loadAll();
        toast("インポートが完了しました");
        navigate("home");
      } catch (err) {
        console.error("import failed", err);
        toast("インポートに失敗しました");
      }
    };
    reader.onerror = () => toast("ファイルの読み込みに失敗しました");
    reader.readAsText(file);
  }

  function cleanup() {
    app.removeEventListener("click", onClick);
    app.removeEventListener("change", onFileChange);
  }
}

/* ================= INSTALL BANNER ================= */
let deferredPrompt = null;
window.addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault();
  deferredPrompt = e;
  if (!localStorage.getItem("cl-install-dismissed")) showInstallBanner("android");
});

function isStandalone() {
  return window.matchMedia("(display-mode: standalone)").matches || window.navigator.standalone === true;
}
function isIOS() {
  return /iphone|ipad|ipod/i.test(navigator.userAgent);
}
function showInstallBanner(kind) {
  if (isStandalone() || localStorage.getItem("cl-install-dismissed")) return;
  const bar = document.getElementById("install-banner");
  if (kind === "ios") {
    bar.innerHTML = `<span>共有ボタン 📤 から「ホーム画面に追加」でアプリのように使えます</span>
      <button data-dismiss>閉じる</button>`;
  } else {
    bar.innerHTML = `<span>ホーム画面に追加すると、アプリのように使えます</span>
      <button data-install>追加する</button><button class="cl-dismiss" data-dismiss>✕</button>`;
  }
  bar.style.display = "flex";
  bar.querySelector("[data-dismiss]").addEventListener("click", () => {
    bar.style.display = "none";
    localStorage.setItem("cl-install-dismissed", "1");
  });
  const installBtn = bar.querySelector("[data-install]");
  if (installBtn) {
    installBtn.addEventListener("click", async () => {
      if (!deferredPrompt) return;
      deferredPrompt.prompt();
      await deferredPrompt.userChoice;
      deferredPrompt = null;
      bar.style.display = "none";
    });
  }
}

/* ================= INIT ================= */
let appInitialized = false;
async function init() {
  if (appInitialized) return; // 二重初期化による重複イベント登録を防ぐ
  appInitialized = true;

  await loadAll();
  await renderFromHash();

  if (isIOS() && !isStandalone()) {
    setTimeout(() => showInstallBanner("ios"), 1200);
  }

  if ("serviceWorker" in navigator) {
    try {
      await navigator.serviceWorker.register("./sw.js");
    } catch (err) {
      console.warn("SW registration failed", err);
    }
  }
}

document.addEventListener("DOMContentLoaded", init);
