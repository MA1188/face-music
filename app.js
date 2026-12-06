/* 视觉识别 · 人脸触发音乐
 * 依赖：vendor/human.js (MIT, https://github.com/vladmandic/human)
 * 模型：models/blazeface.* + models/faceres.*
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

  const DEFAULTS = { threshold: 0.62, consecutive: 3, cooldownMs: 8000, muted: false, mirror: true };

  const S = {
    human: null,
    running: false,
    stream: null,
    people: [],
    settings: { ...DEFAULTS },
    faces: [],
    best: null,
    hits: 0,
    pendingId: null,
    lastFireAt: 0,
    lastDetectAt: 0,
    detectEvery: 130,
    inferMs: 0,
    fps: 0,
    frames: 0,
    fpsAt: 0,
    audio: null,
    ac: null,
    backend: '—',
    wake: null,
    musicBlob: null,
    musicName: '',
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
    $('#cfVal').textContent = S.settings.consecutive;
    $('#cdVal').textContent = Math.round(S.settings.cooldownMs / 1000);
  }

  /* ---------------- model ---------------- */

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
        detector: {
          modelPath: 'blazeface.json',
          maxDetected: 8,
          minConfidence: 0.4,
          iouThreshold: 0.3,
          return: true,
          rotation: false,
        },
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
    if (!h) throw new Error('模型初始化失败：' + (lastErr ? lastErr.message : '未知错误'));

    try {
      S.backend = (h.tf && h.tf.getBackend && h.tf.getBackend()) || 'unknown';
    } catch (_) { S.backend = 'unknown'; }

    try { await h.warmup(); } catch (_) { /* warmup 失败不影响识别 */ }
    return h;
  }

  function loadImage(src) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('图片打不开：' + src));
      img.src = src;
    });
  }

  /* ---------------- 名单：预置(people.json) + 本机登记(localStorage) ---------------- */

  const LS_PEOPLE = 'vr.people.v1';

  /* ---------------- 识别音乐（IndexedDB 存音频，刷新不丢） ---------------- */

  function openDB() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open('vr-music', 1);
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

  async function pickMusic(file) {
    if (!file) return;
    try {
      await idbPut('music', file);
      S.musicBlob = file;
      S.musicName = file.name;
      updateMusicLabel();
      showToast('识别时会播放：' + file.name);
    } catch (e) {
      showToast('音乐保存失败：' + e.message, 4000);
    }
  }

  function updateMusicLabel() {
    const box = $('#musicName');
    if (box) box.textContent = S.musicName ? '已选：' + S.musicName : '默认：内置提示音';
  }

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

  async function loadPeople() {
    try {
      const data = await fetch('people.json').then((r) => r.json());
      if (data.settings && !S.hasSavedSettings) {
        Object.assign(S.settings, data.settings);
        syncLabels();
        $('#th').value = S.settings.threshold;
        $('#cf').value = S.settings.consecutive;
        $('#cd').value = Math.round(S.settings.cooldownMs / 1000);
      }
    } catch (_) { /* 没有 people.json 也能跑 */ }

    S.people = loadLocalPeople()
      .filter((p) => Array.isArray(p.embeddings) && p.embeddings.length)
      .map((p) => ({ ...p, source: 'local' }));
    renderPeople();
  }

  function renderPeople() {
    const box = $('#peopleList');
    if (!box) return;
    if (!S.people.length) {
      box.innerHTML = '<span class="muted">还没有登记任何人脸</span>';
      return;
    }
    box.innerHTML = S.people.map((p, i) =>
      `<span class="chip">${p.name}${p.source === 'local'
        ? `<button data-del="${i}" aria-label="删除">×</button>` : ''}</span>`
    ).join('');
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
      S.people.push({ ...person, source: 'local' });
      renderPeople();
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
    const person = S.people[index];
    if (!person || person.source !== 'local') return;
    S.people.splice(index, 1);
    saveLocalPeople(S.people.filter((p) => p.source === 'local').map((p) => ({
      id: p.id, name: p.name, music: p.music || '', embeddings: p.embeddings,
    })));
    renderPeople();
  }

  /* ---------------- camera ---------------- */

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

  /* ---------------- matching ---------------- */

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

  /** 每个登记人当前画面的最高分，用来判断"到底像谁" */
  function perPersonScores() {
    return S.people.map((p) => {
      let best = 0;
      if (Array.isArray(p.embeddings)) {
        for (const f of S.faces) {
          if (!f.emb) continue;
          for (const e of p.embeddings) {
            const s = similarity(f.emb, e);
            if (s > best) best = s;
          }
        }
      }
      return `${p.name} ${best.toFixed(2)}`;
    }).join('  ·  ');
  }

  function handleResult(res) {
    const faces = (res.face || []).filter((f) => f.box && f.score >= 0.3);
    S.faces = faces.map((f) => {
      const m = scoreFace(f);
      return { box: f.box, score: f.score, sim: m.sim, person: m.person, emb: f.embedding };
    });

    let best = null;
    for (const f of S.faces) {
      if (f.person && (!best || f.sim > best.sim)) best = f;
    }
    S.best = best;

    const th = S.settings.threshold;
    if (best && best.sim >= th) {
      if (S.pendingId === best.person.id) S.hits += 1;
      else { S.pendingId = best.person.id; S.hits = 1; }
    } else {
      S.hits = 0;
      S.pendingId = null;
    }

    if (S.hits >= S.settings.consecutive) {
      const now = Date.now();
      if (now - S.lastFireAt > S.settings.cooldownMs) {
        S.lastFireAt = now;
        trigger(best.person, best.sim);
      }
    }

    if (S.debugLog) {
      console.log('[match]', S.faces.map((f) =>
        `${f.person ? f.person.name : '—'}:${f.sim.toFixed(4)}`).join(' | '), 'th=' + th);
    }

    el.debug.textContent =
      `backend: ${S.backend}\n` +
      `人脸数: ${S.faces.length}  推理: ${S.inferMs.toFixed(0)} ms\n` +
      `阈值: ${th.toFixed(2)}  连续: ${S.hits}/${S.settings.consecutive}\n` +
      (perPersonScores() || '名单为空');
  }

  /* ---------------- 触发反馈 ---------------- */

  function trigger(person, sim) {
    console.log('[trigger]', person.name, (sim * 100).toFixed(1) + '%');
    el.bannerName.textContent = person.name;
    el.banner.classList.remove('hidden');
    clearTimeout(bannerTimer);
    bannerTimer = setTimeout(() => el.banner.classList.add('hidden'), 4200);
    setStatus(`识别到 ${person.name} · ${(sim * 100).toFixed(0)}%`, 'live');
    if (navigator.vibrate) navigator.vibrate([24, 60, 24]);

    if (S.settings.muted) return;

    stopAudio();
    if (person.music) {
      const a = new Audio(person.music);
      a.volume = 0.95;
      a.play().then(() => { S.audio = a; }).catch(() => playJingle());
    } else if (S.musicBlob) {
      const url = URL.createObjectURL(S.musicBlob);
      const a = new Audio(url);
      a.volume = 0.95;
      a.onended = () => URL.revokeObjectURL(url);
      a.play().then(() => { S.audio = a; }).catch(() => {
        URL.revokeObjectURL(url);
        playJingle();
      });
    } else {
      playJingle();
    }
  }

  function stopAudio() {
    if (S.audio) {
      try { S.audio.pause(); S.audio.currentTime = 0; } catch (_) { /* ignore */ }
      S.audio = null;
    }
  }

  function audioCtx() {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    if (!S.ac) S.ac = new AC();
    if (S.ac.state === 'suspended') S.ac.resume();
    return S.ac;
  }

  /** 没有配音乐时的默认反馈：一小段上扬的电子音 */
  function playJingle() {
    const ac = audioCtx();
    if (!ac) return;
    const t0 = ac.currentTime + 0.03;
    const master = ac.createGain();
    master.gain.value = 0.26;
    master.connect(ac.destination);

    const seq = [
      [523.25, 0.00, 0.16],
      [659.25, 0.13, 0.16],
      [783.99, 0.26, 0.16],
      [1046.5, 0.39, 0.55],
      [783.99, 0.72, 0.18],
      [1046.5, 0.86, 0.80],
    ];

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

      ctx.lineWidth = ok ? 3 : 2;
      ctx.strokeStyle = color;
      roundRect(ctx, b.x, b.y, b.w, b.h, 14);
      ctx.stroke();

      if (ok) {
        ctx.save();
        ctx.shadowColor = 'rgba(53,208,127,0.6)';
        ctx.shadowBlur = 18;
        ctx.stroke();
        ctx.restore();
      }

      const label = f.person
        ? `${f.person.name} ${(f.sim * 100).toFixed(0)}%`
        : `未登记 ${(f.sim * 100).toFixed(0)}%`;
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
      el.splashStatus.textContent = '加载模型（首次约 10 MB）…';
      S.human = await buildHuman();
      el.splashStatus.textContent = '读取名单…';
      await loadPeople();
      try {
        S.musicBlob = await idbGet('music');
        S.musicName = S.musicBlob && S.musicBlob.name ? S.musicBlob.name : '';
      } catch (_) { /* 没有音乐也能跑 */ }
      updateMusicLabel();
      const n = S.people.length;
      el.splashStatus.textContent = `已就绪 · ${n} 个对象 · 后端 ${S.backend}`;
      el.startBtn.disabled = false;
      const enrollBtn = $('#enrollBtn');
      if (enrollBtn) enrollBtn.classList.remove('disabled');

      // 免点按模式：index.html?autostart=1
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
      audioCtx(); // 在用户手势里创建音频上下文，避免后续被静音策略拦截
      await openCamera();
    } catch (e) {
      el.splashStatus.textContent = '摄像头打不开：' + e.message;
      el.startBtn.disabled = false;
      return;
    }

    el.splash.classList.add('hidden');
    S.running = true;
    if (!S.people.length) showToast('还没登记任何人脸，现在只会画框不会放音乐', 4000);
    S.lastDetectAt = 0;
    S.fpsAt = performance.now();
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
    const musicInput = $('#musicFile');
    if (musicInput) {
      musicInput.addEventListener('change', (e) => pickMusic(e.target.files && e.target.files[0]));
    }
    $('#flipBtn').addEventListener('click', async () => {
      S.settings.mirror = !S.settings.mirror;
      $('#mirror').checked = S.settings.mirror;
      saveSettings();
      if (S.running) {
        try { await openCamera(); } catch (e) { showToast(e.message); }
      }
    });

    $('#panelBtn').addEventListener('click', () => el.panel.classList.toggle('hidden'));
    $('#panelClose').addEventListener('click', () => el.panel.classList.add('hidden'));

    $('#th').addEventListener('input', (e) => {
      S.settings.threshold = parseFloat(e.target.value);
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
