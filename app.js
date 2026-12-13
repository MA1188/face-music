/* 视觉识别 · 看到目标就放对应的音乐
 *
 * 两类识别：
 *   1) 人脸   human.js 的 blazeface（检测）+ faceres（1024 维特征），1:N 比对
 *   2) 物体   COCO-SSD（ssdlite），识别 cat / dog 等类别
 *
 * 依赖：vendor/human.js (MIT, vladmandic/human)
 *       vendor/coco-ssd.min.js (Apache-2.0, tensorflow/tfjs-models)
 *       models/blazeface.* + models/faceres.*
 *       models/coco/*（ssdlite_mobilenet_v2）
 */
(() => {
  'use strict';

  const $ = (s) => document.querySelector(s);
  const video = $('#video');
  const overlay = $('#overlay');
  const ctx = overlay.getContext('2d', { alpha: true });

  const el = {
    status: $('#status'),
    dot: $('#dot'),
    stats: $('#stats'),
    toast: $('#toast'),
    banner: $('#banner'),
    bannerName: $('#bannerName'),
    splash: $('#splash'),
    startBtn: $('#startBtn'),
    splashStatus: $('#splashStatus'),
    secureWarn: $('#secureWarn'),
    debug: $('#debug'),
    panel: $('#panel'),
  };

  const DEFAULTS = {
    threshold: 0.62,        // 人脸相似度阈值
    objectThreshold: 0.4,   // 物体检测置信度阈值
    consecutive: 3,         // 连续命中帧数
    cooldownMs: 8000,       // 每个目标的冷却
    muted: false,
    mirror: true,
  };

  const LS_PEOPLE = 'vr.people.v1';

  /** 内置物体目标：不需要登记，检测到就触发 */
  const OBJ_TARGETS = [
    { id: 'animal', name: '猫/狗', kind: 'object', labels: ['cat', 'dog'], source: 'builtin' },
  ];

  /* 三种（四种）内置提示音，按目标顺序分配 */
  const MELODIES = [
    [[523.25, 0.00, 0.16], [659.25, 0.13, 0.16], [783.99, 0.26, 0.16], [1046.5, 0.39, 0.55], [783.99, 0.72, 0.18], [1046.5, 0.86, 0.80]],
    [[659.25, 0.00, 0.22], [587.33, 0.24, 0.22], [523.25, 0.48, 0.55]],
    [[880.00, 0.00, 0.11], [1174.66, 0.12, 0.11], [880.00, 0.26, 0.30]],
    [[392.00, 0.00, 0.35], [523.25, 0.30, 0.35], [659.25, 0.60, 0.70]],
  ];

  const S = {
    human: null,
    coco: null,
    cocoState: 'idle',      // idle | loading | ready | failed
    running: false,
    stream: null,
    people: [],             // 人脸目标
    objects: [],            // 本帧检测到的物体
    objTargets: OBJ_TARGETS,
    targets: [],            // people + objTargets
    settings: { ...DEFAULTS },
    faces: [],
    hits: 0,
    pendingId: null,
    lastFire: {},           // id -> 时间戳
    lastDetectAt: 0,
    lastObjAt: 0,
    detectEvery: 130,
    objectEvery: 900,
    objBusy: false,
    objRaw: [],
    objErr: '',
    inferMs: 0,
    objMs: 0,
    fps: 0,
    frames: 0,
    fpsAt: 0,
    audio: null,            // 正在播放的 Audio
    audioUrl: null,
    audioBlobs: {},         // id -> Blob
    ac: null,
    backend: '—',
    wake: null,
    debugLog: new URLSearchParams(location.search).has('debug'),
  };

  let bannerTimer = 0;
  let toastTimer = 0;

  /* ---------------- UI helpers ---------------- */

  function showToast(msg, ms = 2600) {
    el.toast.textContent = msg;
    el.toast.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.toast.classList.add('hidden'), ms);
  }

  function setStatus(text, kind = '') {
    el.status.textContent = text;
    el.dot.className = 'dot' + (kind ? ' ' + kind : '');
  }

  function loadSettings() {
    try {
      const raw = localStorage.getItem('vr.settings');
      S.hasSavedSettings = raw !== null;
      if (raw) Object.assign(S.settings, JSON.parse(raw));
    } catch (_) { S.hasSavedSettings = false; }
    $('#th').value = S.settings.threshold;
    $('#ot').value = S.settings.objectThreshold;
    $('#cf').value = S.settings.consecutive;
    $('#cd').value = Math.round(S.settings.cooldownMs / 1000);
    $('#mute').checked = S.settings.muted;
    $('#mirror').checked = S.settings.mirror;
    syncLabels();
  }

  function saveSettings() {
    localStorage.setItem('vr.settings', JSON.stringify(S.settings));
  }

  function syncLabels() {
    $('#thVal').textContent = Number(S.settings.threshold).toFixed(2);
    $('#otVal').textContent = Number(S.settings.objectThreshold).toFixed(2);
    $('#cfVal').textContent = S.settings.consecutive;
    $('#cdVal').textContent = Math.round(S.settings.cooldownMs / 1000);
  }

  /* ---------------- 模型 ---------------- */

  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src;
      s.onload = resolve;
      s.onerror = () => reject(new Error('脚本加载失败：' + src));
      document.head.appendChild(s);
    });
  }

  async function buildHuman() {
    const Ctor = typeof Human === 'function' ? Human : (window.Human && window.Human.Human);
    if (!Ctor) throw new Error('human.js 没有加载成功');

    const base = {
      modelBasePath: './models/',
      async: true,
      cacheSensitivity: 0,
      debug: false,
      filter: { enabled: true, equalization: true, width: 0 },
      face: {
        enabled: true,
        detector: { modelPath: 'blazeface.json', maxDetected: 8, minConfidence: 0.4, iouThreshold: 0.3, return: true, rotation: false },
        mesh: { enabled: false },
        iris: { enabled: false },
        emotion: { enabled: false },
        age: { enabled: false },
        gender: { enabled: false },
        description: { enabled: true, modelPath: 'faceres.json' },
        antispoof: { enabled: false },
        liveness: { enabled: false },
      },
      hand: { enabled: false },
      body: { enabled: false },
      object: { enabled: false },
      gesture: { enabled: false },
      segmentation: { enabled: false },
    };

    let h = null;
    let lastErr = null;
    for (const backend of ['humangl', 'cpu']) {
      try {
        h = new Ctor({ ...base, backend });
        await h.load();
        break;
      } catch (e) {
        lastErr = e;
        h = null;
        console.warn(`backend ${backend} 初始化失败：`, e.message);
      }
    }
    if (!h) throw new Error('人脸模型初始化失败：' + (lastErr ? lastErr.message : '未知错误'));

    try { S.backend = (h.tf && h.tf.getBackend && h.tf.getBackend()) || 'unknown'; } catch (_) { S.backend = 'unknown'; }
    try { await h.warmup(); } catch (_) { /* ignore */ }
    return h;
  }

  /** COCO-SSD 复用 human 内置的 tfjs 运行时，不再额外加载一份 */
  async function loadCoco() {
    if (S.cocoState === 'ready') return S.coco;
    if (S.cocoState === 'loading') return null;
    S.cocoState = 'loading';
    try {
      if (!S.human || !S.human.tf) throw new Error('拿不到 tfjs 运行时');
      window.tf = S.human.tf;
      if (typeof window.cocoSsd === 'undefined') await loadScript('./vendor/coco-ssd.min.js');
      S.coco = await window.cocoSsd.load({ modelUrl: './models/coco/model.json' });
      S.cocoState = 'ready';
      return S.coco;
    } catch (e) {
      S.cocoState = 'failed';
      console.warn('物体检测加载失败：', e.message);
      showToast('猫/狗识别加载失败，只用人脸识别', 4500);
      return null;
    }
  }

  function loadImage(src) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('图片打不开：' + src));
      img.src = src;
    });
  }

  /* ---------------- 名单与音频存储 ---------------- */

  function loadLocalPeople() {
    try {
      const list = JSON.parse(localStorage.getItem(LS_PEOPLE) || '[]');
      return Array.isArray(list) ? list : [];
    } catch (_) { return []; }
  }

  function saveLocalPeople(list) {
    try { localStorage.setItem(LS_PEOPLE, JSON.stringify(list)); } catch (e) {
      showToast('手机存储写不进去，登记没有保存', 4000);
    }
  }

  function openDB() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open('vr-audio', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('files');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function idbPut(key, value) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('files', 'readwrite');
      tx.objectStore('files').put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async function idbGet(key) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('files', 'readonly');
      const req = tx.objectStore('files').get(key);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
  }

  async function loadTargets() {
    try {
      const data = await fetch('people.json').then((r) => r.json());
      if (data.settings && !S.hasSavedSettings) {
        Object.assign(S.settings, data.settings);
        syncLabels();
        $('#th').value = S.settings.threshold;
        $('#ot').value = S.settings.objectThreshold;
        $('#cf').value = S.settings.consecutive;
        $('#cd').value = Math.round(S.settings.cooldownMs / 1000);
      }
    } catch (_) { /* 没有 people.json 也能跑 */ }

    S.people = loadLocalPeople()
      .filter((p) => Array.isArray(p.embeddings) && p.embeddings.length)
      .map((p) => ({ ...p, kind: 'face', source: 'local' }));

    S.targets = [...S.people, ...S.objTargets];
    S.targets.forEach((t, i) => { t.tone = i % MELODIES.length; });

    renderPeople();
    renderAudioList();
  }

  async function loadAudioBlobs() {
    for (const t of S.targets) {
      try { S.audioBlobs[t.id] = await idbGet('audio:' + t.id); } catch (_) { /* ignore */ }
    }
    renderAudioList();
  }

  /* ---------------- 登记 ---------------- */

  function renderPeople() {
    const box = $('#peopleList');
    if (!box) return;
    if (!S.targets.length) {
      box.innerHTML = '<span class="muted">还没有登记任何人脸</span>';
      return;
    }
    box.innerHTML = S.targets.map((t, i) => {
      const icon = t.kind === 'object' ? '🐾 ' : '';
      const del = t.source === 'local'
        ? `<button data-del="${i}" aria-label="删除">×</button>` : '';
      return `<span class="chip${t.kind === 'object' ? ' chip-obj' : ''}">${icon}${t.name}${del}</span>`;
    }).join('');
  }

  async function enrollFromFile(file) {
    if (!file) return;
    const btn = $('#enrollBtn');
    btn.classList.add('busy');
    const url = URL.createObjectURL(file);
    try {
      const img = await loadImage(url);
      const res = await S.human.detect(img);
      const faces = (res.face || []).filter((f) => f.embedding && f.score > 0.25);
      if (!faces.length) {
        showToast('这张照片里没找到人脸，换一张正面、清楚的', 4500);
        return;
      }
      faces.sort((a, b) => b.box[2] * b.box[3] - a.box[2] * a.box[3]);
      const name = (prompt('给这个人起个名字', '') || '').trim();
      if (!name) return;

      const embedding = Array.from(faces[0].embedding).map((v) => Math.round(v * 1000) / 1000);
      const list = loadLocalPeople();
      const person = { id: 'u' + Date.now(), name, music: '', embeddings: [embedding] };
      list.push(person);
      saveLocalPeople(list);

      S.people.push({ ...person, kind: 'face', source: 'local' });
      S.targets = [...S.people, ...S.objTargets];
      S.targets.forEach((t, i) => { t.tone = i % MELODIES.length; });
      renderPeople();
      renderAudioList();
      showToast(`已登记：${name}（只存在这台手机里）`);
    } catch (e) {
      showToast('处理失败：' + e.message, 4000);
    } finally {
      URL.revokeObjectURL(url);
      btn.classList.remove('busy');
      const input = $('#enrollFile');
      if (input) input.value = '';
    }
  }

  function deletePerson(index) {
    const person = S.targets[index];
    if (!person || person.source !== 'local') return;
    S.people = S.people.filter((p) => p.id !== person.id);
    saveLocalPeople(S.people.map((p) => ({
      id: p.id, name: p.name, music: p.music || '', embeddings: p.embeddings,
    })));
    S.targets = [...S.people, ...S.objTargets];
    S.targets.forEach((t, i) => { t.tone = i % MELODIES.length; });
    renderPeople();
    renderAudioList();
  }

  /* ---------------- 音频 ---------------- */

  function renderAudioList() {
    const box = $('#audioList');
    if (!box) return;
    if (!S.targets.length) { box.innerHTML = '<span class="muted">先登记一个目标</span>'; return; }
    box.innerHTML = S.targets.map((t) => {
      const has = !!S.audioBlobs[t.id];
      const state = has ? '已选' : `默认 ${String.fromCharCode(65 + (t.tone || 0))}`;
      return `<div class="audio-row">
        <span class="aname">${t.kind === 'object' ? '🐾 ' : ''}${t.name}</span>
        <label class="mini">选音频<input type="file" accept="audio/*" data-music="${t.id}" hidden /></label>
        <span class="astate">${state}</span>
      </div>`;
    }).join('');
  }

  async function pickMusic(targetId, file) {
    if (!file || !targetId) return;
    try {
      await idbPut('audio:' + targetId, file);
      S.audioBlobs[targetId] = file;
      const t = S.targets.find((x) => x.id === targetId);
      renderAudioList();
      showToast(`「${t ? t.name : targetId}」的音乐已保存`);
    } catch (e) {
      showToast('音乐保存失败：' + e.message, 4000);
    }
  }

  function stopAudio() {
    if (S.audio) {
      try { S.audio.pause(); S.audio.currentTime = 0; } catch (_) { /* ignore */ }
      S.audio = null;
    }
    if (S.audioUrl) {
      URL.revokeObjectURL(S.audioUrl);
      S.audioUrl = null;
    }
  }

  function audioCtx() {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    if (!S.ac) S.ac = new AC();
    if (S.ac.state === 'suspended') S.ac.resume();
    return S.ac;
  }

  /** 内置提示音；tone 决定是哪一段旋律 */
  function playJingle(tone = 0) {
    const ac = audioCtx();
    if (!ac) return;
    const seq = MELODIES[tone % MELODIES.length];
    const t0 = ac.currentTime + 0.03;
    const master = ac.createGain();
    master.gain.value = 0.26;
    master.connect(ac.destination);

    for (const [freq, at, dur] of seq) {
      const osc = ac.createOscillator();
      const gain = ac.createGain();
      osc.type = 'triangle';
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, t0 + at);
      gain.gain.exponentialRampToValueAtTime(0.9, t0 + at + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + at + dur);
      osc.connect(gain).connect(master);
      osc.start(t0 + at);
      osc.stop(t0 + at + dur + 0.05);
    }

    const pad = ac.createOscillator();
    const padGain = ac.createGain();
    pad.type = 'sine';
    pad.frequency.value = 261.63;
    padGain.gain.setValueAtTime(0.0001, t0);
    padGain.gain.exponentialRampToValueAtTime(0.16, t0 + 0.4);
    padGain.gain.exponentialRampToValueAtTime(0.0001, t0 + 2.0);
    pad.connect(padGain).connect(master);
    pad.start(t0);
    pad.stop(t0 + 2.1);
  }

  /* ---------------- 摄像头 ---------------- */

  async function openCamera() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error('这个浏览器不支持摄像头调用');
    }
    stopCamera();

    const facing = S.settings.mirror ? 'user' : 'environment';
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: facing }, width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false,
      });
    } catch (e) {
      stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
    }

    S.stream = stream;
    video.srcObject = stream;
    video.classList.toggle('mirrored', S.settings.mirror);
    await video.play();
    await new Promise((resolve) => {
      if (video.readyState >= 2) return resolve();
      video.addEventListener('loadeddata', resolve, { once: true });
    });
    resizeCanvas();
  }

  function stopCamera() {
    if (S.stream) {
      S.stream.getTracks().forEach((t) => t.stop());
      S.stream = null;
    }
    video.srcObject = null;
  }

  function resizeCanvas() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    overlay.width = Math.round(overlay.clientWidth * dpr);
    overlay.height = Math.round(overlay.clientHeight * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  /* ---------------- 匹配 ---------------- */

  function similarity(a, b) {
    try {
      const r = S.human.match.similarity(a, b);
      if (typeof r === 'number') return r;
      if (r && typeof r.similarity === 'number') return r.similarity;
    } catch (_) { /* ignore */ }
    return 0;
  }

  function scoreFace(face) {
    let best = { sim: 0, person: null };
    if (!face.embedding) return best;
    for (const p of S.people) {
      if (!Array.isArray(p.embeddings)) continue;
      for (const e of p.embeddings) {
        const s = similarity(face.embedding, e);
        if (s > best.sim) best = { sim: s, person: p };
      }
    }
    return best;
  }

  /** 每帧人脸结果 */
  function handleResult(res) {
    const faces = (res.face || []).filter((f) => f.box && f.score >= 0.3);
    S.faces = faces.map((f) => {
      const m = scoreFace(f);
      return { box: f.box, score: f.score, sim: m.sim, person: m.person, emb: f.embedding };
    });
    evaluate('face');
  }

  /** 低频物体检测（COCO-SSD） */
  async function objectTick() {
    if (!S.running || S.cocoState !== 'ready' || S.objBusy) return;
    const now = performance.now();
    if (now - S.lastObjAt < S.objectEvery) return;
    S.lastObjAt = now;
    S.objBusy = true;
    const t0 = performance.now();
    try {
      const preds = await S.coco.detect(video, 10, 0.2);
      S.objMs = performance.now() - t0;
      S.objErr = '';
      S.objRaw = preds.map((p) => ({ label: p.class, score: p.score }));
      S.objects = preds
        .filter((p) => p.class === 'cat' || p.class === 'dog')
        .map((p) => {
          const target = S.objTargets.find((t) => t.labels.includes(p.class));
          return { label: p.class, score: p.score, box: p.bbox, target };
        });
      evaluate('object');
    } catch (e) {
      S.objErr = e.message;
      console.warn('物体检测失败：', e.message);
    }
    S.objBusy = false;
  }

  /**
   * 统一裁决：人脸优先（更具体），没人脸命中再看物体
   * source 用来区分这次是"人脸帧"还是"物体帧"，避免两者的命中计数互相灌水
   */
  function evaluate(source) {
    const th = S.settings.threshold;
    const oth = S.settings.objectThreshold;

    let best = null;
    for (const f of S.faces) {
      if (f.person && f.sim >= th && (!best || f.sim > best.score)) {
        best = { target: f.person, score: f.sim, kind: 'face', box: f.box };
      }
    }
    if (!best) {
      for (const o of S.objects) {
        if (o.target && o.score >= oth && (!best || o.score > best.score)) {
          best = { target: o.target, score: o.score, kind: 'object', box: o.box };
        }
      }
    }

    // 只有"这一帧的来源"和命中的类型一致时才计数
    const counted = best && ((best.kind === 'face' && source === 'face') || (best.kind === 'object' && source === 'object'));
    const id = best ? best.target.id : null;

    if (counted && S.pendingId === id) S.hits += 1;
    else if (counted) { S.pendingId = id; S.hits = 1; }
    else if (!best) { S.hits = 0; S.pendingId = null; }

    if (best && counted) {
      const need = best.kind === 'object'
        ? Math.min(2, S.settings.consecutive)
        : S.settings.consecutive;
      if (S.hits >= need) {
        const now = Date.now();
        if (now - (S.lastFire[id] || 0) > S.settings.cooldownMs) {
          S.lastFire[id] = now;
          S.hits = 0;
          trigger(best.target, best.score, best.kind);
        }
      }
    }

    updateDebug(th, oth);
  }

  function perTargetScores() {
    const parts = [];
    for (const t of S.people) {
      let best = 0;
      if (Array.isArray(t.embeddings)) {
        for (const f of S.faces) {
          if (!f.emb) continue;
          for (const e of t.embeddings) {
            const s = similarity(f.emb, e);
            if (s > best) best = s;
          }
        }
      }
      parts.push(`${t.name} ${best.toFixed(2)}`);
    }
    for (const t of S.objTargets) {
      let best = 0;
      for (const o of S.objects) if (o.target && o.target.id === t.id && o.score > best) best = o.score;
      parts.push(`${t.name} ${best.toFixed(2)}`);
    }
    return parts.join('  ·  ');
  }

  function rawObjects() {
    if (S.cocoState !== 'ready') return '—';
    if (!S.objRaw.length) return '无';
    return S.objRaw.slice(0, 4)
      .map((o) => `${o.label} ${(o.score * 100).toFixed(0)}%`).join(' · ');
  }

  function updateDebug(th, oth) {
    if (S.debugLog && performance.now() - (S.lastLogAt || 0) > 1000) {
      S.lastLogAt = performance.now();
      console.log('[scores]', S.cocoState, '|', rawObjects(), '|', perTargetScores());
    }
    const objState = { idle: '未加载', loading: '加载中', ready: '已就绪', failed: '失败' }[S.cocoState] || S.cocoState;
    el.debug.textContent =
      `backend: ${S.backend} · 物体: ${objState}\n` +
      `人脸 ${S.faces.length} 个 · 推理 ${S.inferMs.toFixed(0)} ms` +
      (S.cocoState === 'ready' ? ` · 物体 ${S.objMs.toFixed(0)} ms` : '') + '\n' +
      `阈值 人脸 ${th.toFixed(2)} / 物体 ${oth.toFixed(2)} · 连续 ${S.hits}/${S.settings.consecutive}\n` +
      (S.objErr ? `物体报错: ${S.objErr}\n` : '') +
      `原始检测: ${rawObjects()}\n` +
      (perTargetScores() || '名单为空');
  }

  /* ---------------- 触发 ---------------- */

  function trigger(target, score, kind) {
    console.log('[trigger]', target.name, kind, (score * 100).toFixed(1) + '%');
    el.bannerName.textContent = target.name;
    el.banner.classList.remove('hidden');
    clearTimeout(bannerTimer);
    bannerTimer = setTimeout(() => el.banner.classList.add('hidden'), 4200);
    setStatus(`识别到 ${target.name} · ${(score * 100).toFixed(0)}%`, 'live');
    if (navigator.vibrate) navigator.vibrate([24, 60, 24]);

    if (S.settings.muted) return;

    stopAudio();
    const blob = S.audioBlobs[target.id];
    if (blob) {
      const url = URL.createObjectURL(blob);
      const a = new Audio(url);
      a.volume = 0.95;
      a.onended = () => URL.revokeObjectURL(url);
      a.play()
        .then(() => { S.audio = a; S.audioUrl = url; })
        .catch(() => { URL.revokeObjectURL(url); playJingle(target.tone || 0); });
    } else {
      playJingle(target.tone || 0);
    }
  }

  /* ---------------- 绘制 ---------------- */

  function mapBox(box) {
    const W = overlay.clientWidth;
    const H = overlay.clientHeight;
    const vw = video.videoWidth || 1;
    const vh = video.videoHeight || 1;
    const scale = Math.max(W / vw, H / vh);
    const dw = vw * scale;
    const dh = vh * scale;
    const ox = (W - dw) / 2;
    const oy = (H - dh) / 2;

    const [x, y, w, h] = box;
    let left = x * scale + ox;
    if (S.settings.mirror) left = W - (x * scale + ox + w * scale);
    return { x: left, y: y * scale + oy, w: w * scale, h: h * scale };
  }

  function roundRect(c, x, y, w, h, r) {
    c.beginPath();
    c.moveTo(x + r, y);
    c.arcTo(x + w, y, x + w, y + h, r);
    c.arcTo(x + w, y + h, x, y + h, r);
    c.arcTo(x, y + h, x, y, r);
    c.arcTo(x, y, x + w, y, r);
    c.closePath();
  }

  function labelBox(b, label, color, dashed) {
    const W = overlay.clientWidth;
    ctx.save();
    ctx.lineWidth = 2.5;
    ctx.strokeStyle = color;
    if (dashed) ctx.setLineDash([6, 5]);
    roundRect(ctx, b.x, b.y, b.w, b.h, 14);
    ctx.stroke();
    ctx.restore();

    ctx.font = '600 13px -apple-system, "PingFang SC", system-ui, sans-serif';
    const tw = ctx.measureText(label).width;
    const padX = 8;
    const lh = 24;
    const lx = Math.min(Math.max(b.x, 6), W - tw - padX * 2 - 6);
    const ly = Math.max(b.y - lh - 6, 6);

    ctx.fillStyle = 'rgba(8,12,16,0.78)';
    roundRect(ctx, lx, ly, tw + padX * 2, lh, 8);
    ctx.fill();
    ctx.fillStyle = color;
    ctx.textBaseline = 'middle';
    ctx.fillText(label, lx + padX, ly + lh / 2 + 0.5);
  }

  function draw() {
    const W = overlay.clientWidth;
    const H = overlay.clientHeight;
    ctx.clearRect(0, 0, W, H);
    if (!S.running) return;

    const th = S.settings.threshold;
    for (const f of S.faces) {
      const b = mapBox(f.box);
      const ok = f.person && f.sim >= th;
      const near = f.person && !ok && f.sim >= th * 0.8;
      const color = ok ? '#35d07f' : near ? '#ffb020' : 'rgba(255,255,255,0.55)';
      const label = f.person
        ? `${f.person.name} ${(f.sim * 100).toFixed(0)}%`
        : `未登记 ${(f.sim * 100).toFixed(0)}%`;
      labelBox(b, label, color, false);
    }

    const oth = S.settings.objectThreshold;
    for (const o of S.objects) {
      const b = mapBox(o.box);
      const ok = o.score >= oth;
      const color = ok ? '#4cc9f0' : 'rgba(76,201,240,0.45)';
      labelBox(b, `${o.label} ${(o.score * 100).toFixed(0)}%`, color, true);
    }
  }

  /* ---------------- 主循环 ---------------- */

  async function loop() {
    if (!S.running) return;

    S.frames += 1;
    const now = performance.now();
    if (now - S.fpsAt >= 1000) {
      S.fps = (S.frames * 1000) / (now - S.fpsAt);
      S.frames = 0;
      S.fpsAt = now;
      el.stats.textContent = `${S.fps.toFixed(0)} fps · ${S.inferMs.toFixed(0)} ms`;
    }

    if (now - S.lastDetectAt >= S.detectEvery && video.readyState >= 2) {
      S.lastDetectAt = now;
      const t0 = performance.now();
      try {
        const res = await S.human.detect(video);
        S.inferMs = performance.now() - t0;
        handleResult(res);
      } catch (e) {
        console.error(e);
      }
    }

    objectTick(); // 自己按 objectEvery 节流，不阻塞
    draw();
    requestAnimationFrame(loop);
  }

  /* ---------------- 启动 ---------------- */

  async function boot() {
    loadSettings();
    if (!window.isSecureContext) {
      el.secureWarn.classList.remove('hidden');
      el.secureWarn.textContent =
        '当前不是 HTTPS / localhost，浏览器禁止调用摄像头。\n\n' +
        '在手机 Chrome 里打开 chrome://flags/#unsafely-treat-insecure-origin-as-secure，\n' +
        'Enabled，把下面这个地址填进去，重启浏览器：\n' +
        location.origin +
        '\n\n（详见电脑上的 README.md）';
      el.startBtn.disabled = true;
      el.splashStatus.textContent = '摄像头不可用';
      return;
    }

    el.startBtn.disabled = true;
    try {
      el.splashStatus.textContent = '加载人脸模型…';
      S.human = await buildHuman();
      el.splashStatus.textContent = '读取名单…';
      await loadTargets();
      await loadAudioBlobs();

      const n = S.people.length;
      el.splashStatus.textContent = `已就绪 · ${n} 张人脸 + ${S.objTargets.length} 类物体 · ${S.backend}`;
      el.startBtn.disabled = false;
      const enrollBtn = $('#enrollBtn');
      if (enrollBtn) enrollBtn.classList.remove('disabled');

      // 物体模型在后台加载，不挡着开始
      loadCoco().then(() => updateDebug(S.settings.threshold, S.settings.objectThreshold));

      if (new URLSearchParams(location.search).has('autostart')) start();
    } catch (e) {
      console.error(e);
      el.splashStatus.textContent = '初始化失败：' + e.message;
      showToast(e.message, 6000);
    }
  }

  async function start() {
    if (S.running) return;
    el.startBtn.disabled = true;
    el.splashStatus.textContent = '打开摄像头…';
    try {
      audioCtx();
      await openCamera();
    } catch (e) {
      el.splashStatus.textContent = '摄像头打不开：' + e.message;
      el.startBtn.disabled = false;
      return;
    }

    el.splash.classList.add('hidden');
    S.running = true;
    S.lastDetectAt = 0;
    S.fpsAt = performance.now();
    if (!S.people.length) showToast('还没登记任何人脸，现在只会认猫/狗', 4000);
    setStatus('正在识别…', 'live');
    requestAnimationFrame(loop);

    try {
      if ('wakeLock' in navigator) S.wake = await navigator.wakeLock.request('screen');
    } catch (_) { /* ignore */ }
  }

  function bind() {
    el.startBtn.addEventListener('click', start);

    const fileInput = $('#enrollFile');
    if (fileInput) {
      fileInput.addEventListener('change', (e) => enrollFromFile(e.target.files && e.target.files[0]));
    }

    const peopleList = $('#peopleList');
    if (peopleList) {
      peopleList.addEventListener('click', (e) => {
        const idx = e.target && e.target.getAttribute && e.target.getAttribute('data-del');
        if (idx !== null && idx !== undefined) deletePerson(parseInt(idx, 10));
      });
    }

    const audioList = $('#audioList');
    if (audioList) {
      audioList.addEventListener('change', (e) => {
        const id = e.target && e.target.getAttribute && e.target.getAttribute('data-music');
        if (id) pickMusic(id, e.target.files && e.target.files[0]);
      });
    }

    $('#flipBtn').addEventListener('click', async () => {
      S.settings.mirror = !S.settings.mirror;
      $('#mirror').checked = S.settings.mirror;
      saveSettings();
      if (S.running) {
        try { await openCamera(); } catch (e) { showToast(e.message); }
      }
    });

    const reloadBtn = $('#reloadCoco');
    if (reloadBtn) {
      reloadBtn.addEventListener('click', async () => {
        if (S.cocoState === 'loading') { showToast('正在加载，请稍候'); return; }
        S.cocoState = 'idle';
        S.coco = null;
        S.objErr = '';
        showToast('正在重新加载物体模型…');
        const m = await loadCoco();
        showToast(m ? '物体模型已就绪' : '加载失败，检查网络后重试', 4000);
      });
    }

    $('#panelBtn').addEventListener('click', () => el.panel.classList.toggle('hidden'));
    $('#panelClose').addEventListener('click', () => el.panel.classList.add('hidden'));

    $('#th').addEventListener('input', (e) => {
      S.settings.threshold = parseFloat(e.target.value);
      syncLabels(); saveSettings();
    });
    $('#ot').addEventListener('input', (e) => {
      S.settings.objectThreshold = parseFloat(e.target.value);
      syncLabels(); saveSettings();
    });
    $('#cf').addEventListener('input', (e) => {
      S.settings.consecutive = parseInt(e.target.value, 10);
      syncLabels(); saveSettings();
    });
    $('#cd').addEventListener('input', (e) => {
      S.settings.cooldownMs = parseInt(e.target.value, 10) * 1000;
      syncLabels(); saveSettings();
    });
    $('#mute').addEventListener('change', (e) => {
      S.settings.muted = e.target.checked;
      if (S.settings.muted) stopAudio();
      saveSettings();
    });
    $('#mirror').addEventListener('change', async (e) => {
      S.settings.mirror = e.target.checked;
      video.classList.toggle('mirrored', S.settings.mirror);
      saveSettings();
      if (S.running) {
        try { await openCamera(); } catch (err) { showToast(err.message); }
      }
    });

    window.addEventListener('resize', resizeCanvas);
    window.addEventListener('orientationchange', () => setTimeout(resizeCanvas, 300));
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) stopAudio();
    });
  }

  bind();
  boot();
})();
