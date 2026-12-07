(() => {
  'use strict';

  if (window.__MP_INITIALIZED) return;
  window.__MP_INITIALIZED = true;

  const LS_MP_NAME = 'jeketi.mp.name';
  const LS_MP_TOKEN = 'jeketi.mp.token';
  const SS_MP_SESSION = 'jeketi.mp.session';
  const LS_MP_SESSION_BACKUP = 'jeketi.mp.session.backup';
  const SESSION_BACKUP_TTL_MS = 30 * 60 * 1000;
  const MAX_CHAT = 40;
  const TELEMETRY_MS = 550;
  const STATUS_FROM_CODE = ['playing', 'finished', 'failed', 'forfeited'];

  function syncMobileScaleClass() {
    try {
      const coarse = !!(window.matchMedia && window.matchMedia('(pointer: coarse)').matches);
      // index.html scales a 1536x776 iframe on mobile landscape, and game.html sets viewport width=1920
      const isVirtualLandscape = coarse && window.innerWidth >= 960;
      document.documentElement.classList.toggle('mp-mobile-virtual', isVirtualLandscape);
    } catch {}
  }
  syncMobileScaleClass();
  window.addEventListener('resize', syncMobileScaleClass);
  window.addEventListener('orientationchange', () => setTimeout(syncMobileScaleClass, 120));
  if (window.visualViewport) window.visualViewport.addEventListener('resize', syncMobileScaleClass);

  function getOrCreatePlayerToken() {
    try {
      let tok = sessionStorage.getItem(LS_MP_TOKEN) || localStorage.getItem(LS_MP_TOKEN);
      if (tok && tok.length >= 8) {
        sessionStorage.setItem(LS_MP_TOKEN, tok);
        return tok;
      }
      const arr = new Uint8Array(12);
      if (window.crypto && crypto.getRandomValues) crypto.getRandomValues(arr);
      else for (let i = 0; i < arr.length; i++) arr[i] = Math.floor(Math.random() * 256);
      tok = Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
      sessionStorage.setItem(LS_MP_TOKEN, tok);
      localStorage.setItem(LS_MP_TOKEN, tok);
      return tok;
    } catch {
      return 't_' + Math.random().toString(36).slice(2) + Date.now().toString(36);
    }
  }

  function saveRoomSession(room) {
    if (!room || !room.code) return;
    const me = Array.isArray(room.players) ? room.players.find((p) => p.id === state.clientId) : null;
    const payload = {
      code: room.code,
      playerToken: state.playerToken,
      name: (me && me.name) || getSavedName() || 'Player',
      wasHost: room.hostId === state.clientId,
      settings: room.settings || null,
      savedAt: Date.now(),
    };
    const json = JSON.stringify(payload);
    try { sessionStorage.setItem(SS_MP_SESSION, json); } catch {}
    try { localStorage.setItem(LS_MP_SESSION_BACKUP, json); } catch {}
  }

  function loadRoomSession() {
    try {
      const rawSession = sessionStorage.getItem(SS_MP_SESSION);
      if (rawSession) {
        const parsed = JSON.parse(rawSession);
        if (parsed && parsed.code) return parsed;
      }
    } catch {}
    try {
      const rawBackup = localStorage.getItem(LS_MP_SESSION_BACKUP);
      if (rawBackup) {
        const parsed = JSON.parse(rawBackup);
        if (parsed && parsed.code && (!parsed.savedAt || Date.now() - parsed.savedAt <= SESSION_BACKUP_TTL_MS)) {
          return parsed;
        }
      }
    } catch {}
    return null;
  }

  function clearRoomSession() {
    try { sessionStorage.removeItem(SS_MP_SESSION); } catch {}
    try { localStorage.removeItem(LS_MP_SESSION_BACKUP); } catch {}
  }

  // =========================================================================
  // 1. State & Clock Synchronization (NTP-lite)
  // =========================================================================
  const state = {
    ws: null,
    wsConnected: false,
    clientId: null,
    playerToken: getOrCreatePlayerToken(),
    reconnectTimer: null,
    reconnectAttempt: 0,
    resumingSession: false,
    serverStatus: null,
    serverOffsetMs: 0, // serverNow ≈ Date.now() + serverOffsetMs
    rttMs: 0,
    pingSamples: [],
    room: null,
    myVotedSongId: null,
    viewingResults: null,
    publicRooms: null,
    publicRoomsLoading: false,
    lastExplorerFetchAt: 0,
    rouletteToken: 0,
    chatLog: [],
    modalOpen: false,
    reopenAfterOptions: false,
    songPickerOpen: false,
    songSearch: '',
    errorMsg: '',
    // Active match runtime
    matchActive: false,
    matchId: null,
    matchSettings: null,
    matchFinishedLocal: false,
    pendingStartAt: null,
    telemetryTimer: null,
    lastSentKey: '',
    liveRows: [],
    hudElMap: new Map(),
    pendingInviteCode: '',
  };

  function getServerNow() {
    return Date.now() + state.serverOffsetMs;
  }

  function recordClockSample(t0, serverTime) {
    const t1 = Date.now();
    const rtt = Math.max(0, t1 - t0);
    const offset = serverTime + rtt / 2 - t1;
    state.pingSamples.push({ rtt, offset });
    if (state.pingSamples.length > 5) state.pingSamples.shift();
    // Pick median/lowest-RTT sample to reject jitter spikes
    const sorted = state.pingSamples.slice().sort((a, b) => a.rtt - b.rtt);
    const best = sorted[0];
    state.rttMs = Math.round(best.rtt);
    state.serverOffsetMs = best.offset;
  }

  // Expose minimal API for updater.js guard & diagnostics
  window.__MP = {
    inRoom: () => !!state.room,
    inMatch: () => !!state.matchActive,
    getState: () => ({
      connected: state.wsConnected,
      clientId: state.clientId,
      roomCode: state.room ? state.room.code : null,
      matchActive: state.matchActive,
      rttMs: state.rttMs,
    }),
  };

  // =========================================================================
  // 2. Safe Bridge to game.js Globals (Non-Intrusive)
  // =========================================================================
  function getSongs() {
    return Array.isArray(window.SONGS) ? window.SONGS : [];
  }

  function findSongById(id) {
    return getSongs().find((s) => s && s.id === id) || getSongs()[0] || null;
  }

  function unlockAudioFromGesture() {
    // Critical for iOS Safari & Chrome Mobile autoplay policy
    try {
      if (typeof window.unlockMusic === 'function') window.unlockMusic();
    } catch {}
    try {
      if (typeof window.ensureAudio === 'function') window.ensureAudio();
    } catch {}
    try {
      if (typeof audioCtx !== 'undefined' && audioCtx && audioCtx.state === 'suspended') {
        audioCtx.resume().catch(() => {});
      }
    } catch {}
  }

  function readGameSnapshot() {
    try {
      const sc = typeof score === 'number' ? score : 0;
      const cb = typeof combo === 'number' ? combo : 0;
      const mcb = typeof maxCombo === 'number' ? maxCombo : cb;
      const mc = typeof missCount === 'number' ? missCount : 0;
      const ml = typeof missLimit === 'number' && missLimit > 0 ? missLimit : 20;
      const accFrac = typeof window.calcAccuracy === 'function' ? window.calcAccuracy() : 1;
      const accPct = Math.round(accFrac * 1000) / 10;
      const curMode = typeof mode === 'string' ? mode : 'idle';
      const lifePct = Math.max(0, Math.min(100, Math.round(((ml - mc) / ml) * 100)));
      const st = typeof stats === 'object' && stats ? {
        PERFECT: stats.PERFECT || 0,
        GREAT: stats.GREAT || 0,
        GOOD: stats.GOOD || 0,
        BAD: stats.BAD || 0,
        MISS: stats.MISS || 0,
      } : null;
      const jc = typeof judgedCount === 'number' ? judgedCount : 0;
      const isFairMatch = !!(state.matchActive && state.matchSettings && state.matchSettings.fairMode);
      let grade = 'C';
      if (isFairMatch) {
        if (jc > 0 && accFrac >= 0.95 && (!st || st.MISS === 0)) grade = 'SS';
        else if (accFrac >= 0.90) grade = 'S';
        else if (accFrac >= 0.85) grade = 'A';
        else if (accFrac >= 0.80) grade = 'B';
      } else if (typeof window.gradeFor === 'function') {
        grade = window.gradeFor(accFrac, sc);
      }
      const fc = !!(st && st.MISS === 0 && jc > 0);
      const ap = !!(fc && st && st.BAD === 0 && st.GREAT === 0 && st.GOOD === 0);
      return { score: sc, combo: cb, maxCombo: mcb, acc: accPct, miss: mc, lifePct, mode: curMode, stats: st, grade, fc, ap };
    } catch {
      return { score: 0, combo: 0, maxCombo: 0, acc: 100, miss: 0, lifePct: 100, mode: 'idle', stats: null, grade: 'C', fc: false, ap: false };
    }
  }

  // Install one-time reversible hooks on game.js global functions
  const orig = {
    pauseGame: window.pauseGame,
    triggerGameOver: window.triggerGameOver,
    showResults: window.showResults,
    runIntro: window.runIntro,
    runStartCountdown: window.runStartCountdown,
    loadSongAudio: window.loadSongAudio,
    shopBeginRun: window.Shop && window.Shop.beginRun ? window.Shop.beginRun.bind(window.Shop) : null,
    shopGetRun: window.Shop && window.Shop.getRun ? window.Shop.getRun.bind(window.Shop) : null,
    treasureRoll: window.Treasure && window.Treasure.roll ? window.Treasure.roll.bind(window.Treasure) : null,
    lbOnResults: window.Leaderboard && window.Leaderboard.onResults ? window.Leaderboard.onResults.bind(window.Leaderboard) : null,
  };

  // Direct Asset Offload: rewrite song asset URLs to upstream CDN so audio, charts, & covers
  // stream directly from upstream (0 bytes through Render) without CORS errors.
  const mpCfg = window.__MP_CONFIG || {};
  const UPSTREAM_CDN = typeof mpCfg.upstreamOrigin === 'string' ? mpCfg.upstreamOrigin.replace(/\/+$/, '') : '';
  const OFFLOAD_ON = !!(mpCfg.offloadAssets && UPSTREAM_CDN && UPSTREAM_CDN !== location.origin);
  const warmedAudioUrls = new Set();
  let preloadingMatchAudio = false;

  function toUpstreamUrl(u) {
    if (typeof u !== 'string' || !u || /^(https?:|data:|blob:|\/)/i.test(u)) return u;
    return UPSTREAM_CDN + '/' + u.replace(/^\.?\//, '');
  }

  if (OFFLOAD_ON) {
    try {
      if (Array.isArray(window.SONGS)) {
        window.SONGS.forEach((s) => {
          if (!s) return;
          if (typeof s.audio === 'string') s.audio = toUpstreamUrl(s.audio);
          if (typeof s.previewAudio === 'string') s.previewAudio = toUpstreamUrl(s.previewAudio);
          if (typeof s.chart === 'string') s.chart = toUpstreamUrl(s.chart);
          if (typeof s.cover === 'string') s.cover = toUpstreamUrl(s.cover);
        });
      }
      // Also rewrite already-rendered relative cover images in #song-grid to skip 302 redirects
      document.querySelectorAll('#song-grid img[src^="images/"]').forEach((im) => {
        im.setAttribute('src', toUpstreamUrl(im.getAttribute('src')));
      });
    } catch {}

    // Override loadSongAudio for cross-origin URLs so it never triggers doomed CORS fetch() calls
    if (typeof orig.loadSongAudio === 'function') {
      window.loadSongAudio = async function (song) {
        if (!song || !song.audio) return null;
        const isCrossOrigin = /^https?:\/\//i.test(song.audio) && !song.audio.startsWith(location.origin + '/');
        if (!isCrossOrigin) {
          return orig.loadSongAudio.apply(this, arguments);
        }
        // Only warm HTTP cache during multiplayer match_prepare; return URL directly on startSong()
        if (preloadingMatchAudio && !warmedAudioUrls.has(song.audio)) {
          await new Promise((resolve) => {
            let done = false;
            const isIOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
            const pre = new Audio();
            pre.preload = 'auto';
            const finish = (ok) => {
              if (done) return;
              done = true;
              clearTimeout(timer);
              pre.removeEventListener('canplay', onOk);
              pre.removeEventListener('canplaythrough', onOk);
              pre.removeEventListener('error', onErr);
              try { pre.src = ''; pre.load(); } catch {}
              if (ok) warmedAudioUrls.add(song.audio);
              resolve();
            };
            const onOk = () => finish(true);
            const onErr = () => finish(false);
            pre.addEventListener('canplay', onOk, { once: true });
            pre.addEventListener('canplaythrough', onOk, { once: true });
            pre.addEventListener('error', onErr, { once: true });
            const timer = setTimeout(() => finish(false), isIOS ? 2200 : 4500);
            try {
              pre.src = song.audio;
              pre.load();
            } catch {
              finish(false);
            }
          });
        }
        return song.audio;
      };
    }
  }

  const FAIR_RUN_OBJ = { mult: 1, bonus: 0, center: null, breakdown: { total: 0 }, cards: [] };

  // Fair Mode (No Cards): override Shop.beginRun & Shop.getRun ONLY during MP match with fairMode
  if (window.Shop && orig.shopBeginRun) {
    window.Shop.beginRun = function (song) {
      if (state.matchActive && state.matchSettings && state.matchSettings.fairMode) {
        return FAIR_RUN_OBJ;
      }
      return orig.shopBeginRun(song);
    };
    if (orig.shopGetRun) {
      window.Shop.getRun = function () {
        if (state.matchActive && state.matchSettings && state.matchSettings.fairMode) {
          return FAIR_RUN_OBJ;
        }
        return orig.shopGetRun();
      };
    }
  }

  // Suppress random Treasure chest animation during MP matches so everyone finishes cleanly together
  if (window.Treasure && orig.treasureRoll) {
    window.Treasure.roll = function (song) {
      if (state.matchActive) return false;
      return orig.treasureRoll(song);
    };
  }

  // Protect official @bnuratmaja Supabase leaderboard from multiplayer runs
  if (window.Leaderboard && orig.lbOnResults) {
    window.Leaderboard.onResults = function (song, sc, acc) {
      if (state.matchActive) {
        const btn = document.getElementById('lb-submit');
        if (btn) btn.classList.remove('on');
        return;
      }
      return orig.lbOnResults(song, sc, acc);
    };
  }

  // Pause prevention during synchronized MP matches (non-pausing forfeit confirmation instead)
  if (typeof orig.pauseGame === 'function') {
    window.pauseGame = function () {
      if (state.matchActive) {
        // Ignore visibilitychange/accidental pause; audio keeps running in sync
        return;
      }
      return orig.pauseGame.apply(this, arguments);
    };
  }

  // No-Fail & Failed-Spectator handling
  if (typeof orig.triggerGameOver === 'function') {
    window.triggerGameOver = function () {
      if (!state.matchActive) {
        return orig.triggerGameOver.apply(this, arguments);
      }
      if (state.matchSettings && state.matchSettings.noFail) {
        // Keep playing! Update telemetry so others can see misses, but never stop audio.
        return;
      }
      // Hard-fail mode: end local play cleanly, report failed result, open waiting/podium overlay
      finishLocalMatch(true);
    };
  }

  // Intercept end-of-song results during MP match so singleplayer localStorage bests & official leaderboard stay untouched
  if (typeof orig.showResults === 'function') {
    window.showResults = function () {
      if (!state.matchActive) {
        return orig.showResults.apply(this, arguments);
      }
      finishLocalMatch(false);
    };
  }

  function installSyncedStartHooks(startAt) {
    window.runIntro = function (token, done) {
      if (!state.matchActive) {
        return orig.runIntro.apply(this, arguments);
      }
      // Fast, clean intro fade so players enter the synced countdown well before startAt
      const alive = () => {
        try { return token === playToken && mode === 'starting'; } catch { return false; }
      };
      try {
        introT0 = performance.now();
        if (playfieldEl && playfieldEl.animate) {
          playfieldEl.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 350, easing: 'ease-out' });
        }
        document.body.classList.add('intro-hud-in');
        document.body.classList.remove('intro-hud');
        setTimeout(() => document.body.classList.remove('intro-hud-in'), 500);
      } catch {}

      const t0 = performance.now();
      const checkReady = () => {
        if (!alive()) return;
        const waited = performance.now() - t0;
        const rem = startAt - getServerNow();
        let audioReady = true;
        try { audioReady = music.readyState >= 2; } catch { audioReady = true; }
        // Proceed as soon as audio is buffered (min 300ms for smooth fade) or when approaching 3.1s before startAt
        if ((audioReady && waited >= 300) || rem <= 3150 || waited >= 2500) {
          try { introLoadingEl.style.display = 'none'; } catch {}
          done();
          return;
        }
        setTimeout(checkReady, 50);
      };
      setTimeout(checkReady, 60);
    };

    window.runStartCountdown = function (token, done) {
      if (!state.matchActive) {
        return orig.runStartCountdown.apply(this, arguments);
      }
      const alive = () => {
        try { return token === playToken && mode === 'starting'; } catch { return false; }
      };

      let lastShown = 0;
      let warmedHud = false;
      let warmedFx = false;

      const tick = () => {
        if (!alive()) {
          restoreStartHooks();
          return;
        }
        const rem = startAt - getServerNow();
        if (rem <= 0) {
          try { countdownEl.classList.remove('show'); } catch {}
          restoreStartHooks();
          done();
          return;
        }

        const n = Math.min(3, Math.ceil(rem / 1000));
        if (n !== lastShown && rem <= 3100) {
          lastShown = n;
          if (!warmedHud && n === 3) {
            warmedHud = true;
            try { if (typeof prewarmHud === 'function') prewarmHud(); } catch {}
            setTimeout(() => { if (alive()) { try { if (typeof warmAudio === 'function') warmAudio(); } catch {} } }, 250);
          }
          if (n === 2) {
            try { if (typeof autoPickQuality === 'function') autoPickQuality(); } catch {}
          }
          if (!warmedFx && n === 1) {
            warmedFx = true;
            try { if (typeof warmFx === 'function') warmFx(); } catch {}
          }
          try {
            countdownEl.classList.add('show');
            countdownEl.textContent = String(n);
            countdownEl.animate([
              { transform: 'scale(1.6)', opacity: 0 },
              { transform: 'scale(1)', opacity: 1, offset: 0.25 },
              { transform: 'scale(0.9)', opacity: 0.85 },
            ], { duration: 920, easing: 'ease-out' });
            if (typeof playCountdownBeep === 'function') playCountdownBeep(n);
          } catch {}
        }

        // Precision final scheduling without busy-spinning
        const delay = rem > 120 ? Math.min(80, rem - 50) : Math.max(4, rem);
        setTimeout(tick, delay);
      };
      tick();
    };
  }

  function restoreStartHooks() {
    if (orig.runIntro) window.runIntro = orig.runIntro;
    if (orig.runStartCountdown) window.runStartCountdown = orig.runStartCountdown;
  }

  // =========================================================================
  // 3. Match Lifecycle (Prepare -> Sync Start -> Telemetry -> Finish)
  // =========================================================================
  async function handleMatchPrepare(msg) {
    const song = findSongById(msg.songId);
    state.matchId = msg.matchId;
    state.matchSettings = msg.settings || { fairMode: true, noFail: true };
    state.matchFinishedLocal = false;
    state.viewingResults = null;
    state.liveRows = [];
    state.reopenAfterOptions = false;
    try {
      if (typeof window.closeOptions === 'function') window.closeOptions();
    } catch {}
    closeModal();
    const roulettePromise = showSyncBannerWithRoulette(song, msg.voteResult || null);

    if (!song) {
      wsSend({ type: 'match_loaded', matchId: msg.matchId, ok: false });
      return;
    }

    try {
      // Run chart/audio preloading IN PARALLEL with the lightweight roulette animation
      preloadingMatchAudio = true;
      const jobs = [roulettePromise];
      if (typeof window.loadChartFor === 'function') jobs.push(window.loadChartFor(song));
      if (typeof window.loadSongAudio === 'function') jobs.push(window.loadSongAudio(song));
      await Promise.all(jobs);
      wsSend({ type: 'match_loaded', matchId: msg.matchId, ok: true });
    } catch (err) {
      console.warn('[MP] preload failed:', err);
      wsSend({ type: 'match_loaded', matchId: msg.matchId, ok: false });
    } finally {
      preloadingMatchAudio = false;
    }
  }

  function handleMatchStart(msg) {
    if (state.matchId && msg.matchId !== state.matchId) return;
    const song = findSongById(msg.songId);
    hideSyncBanner();
    if (!song) return;

    state.matchId = msg.matchId;
    state.matchSettings = msg.settings || state.matchSettings || { fairMode: true, noFail: true };
    state.matchActive = true;
    state.matchFinishedLocal = false;
    state.lastSentKey = '';
    document.body.classList.add('mp-match-active');
    updateLaunchBtnVisibility();
    showLiveHud();

    // Ensure fullscreen/landscape on touch devices just like proceedSong()
    try {
      if (window.matchMedia && matchMedia('(pointer: coarse)').matches) {
        if (typeof window.tryFullscreen === 'function') window.tryFullscreen();
        if (typeof window.tryLandscapeLock === 'function') window.tryLandscapeLock();
      }
    } catch {}

    installSyncedStartHooks(msg.startAt);
    startTelemetryLoop();

    try {
      if (typeof window.startSong === 'function') {
        window.startSong(song);
      }
    } catch (err) {
      console.error('[MP] startSong failed:', err);
      forfeitLocalMatch();
    }
  }

  function startTelemetryLoop() {
    stopTelemetryLoop();
    state.telemetryTimer = setInterval(() => {
      if (!state.matchActive || state.matchFinishedLocal) return;
      const snap = readGameSnapshot();
      if (snap.mode !== 'playing') return;
      const key = `${snap.score}|${snap.combo}|${snap.miss}|${snap.acc}`;
      if (key === state.lastSentKey) return;
      state.lastSentKey = key;
      wsSend({
        type: 'telemetry',
        m: state.matchId,
        s: snap.score,
        c: snap.combo,
        mc: snap.maxCombo,
        a: snap.acc,
        x: snap.miss,
      });
    }, TELEMETRY_MS);
  }

  function stopTelemetryLoop() {
    if (state.telemetryTimer) {
      clearInterval(state.telemetryTimer);
      state.telemetryTimer = null;
    }
  }

  function finishLocalMatch(failed) {
    if (state.matchFinishedLocal) return;
    state.matchFinishedLocal = true;
    stopTelemetryLoop();
    restoreStartHooks();
    hideForfeitConfirm();

    const snap = readGameSnapshot();
    wsSend({
      type: 'match_finish',
      matchId: state.matchId,
      score: snap.score,
      combo: snap.combo,
      maxCombo: snap.maxCombo,
      acc: snap.acc,
      miss: snap.miss,
      grade: snap.grade,
      fc: snap.fc,
      ap: snap.ap,
      stats: snap.stats,
      failed: !!failed,
    });

    exitGameCleanly();
    openModal();
    renderModal();
  }

  function forfeitLocalMatch() {
    if (!state.matchActive && !(state.room && state.room.state === 'loading')) return;
    state.matchFinishedLocal = true;
    stopTelemetryLoop();
    restoreStartHooks();
    hideForfeitConfirm();
    hideSyncBanner();

    wsSend({
      type: 'match_forfeit',
      matchId: state.matchId,
    });

    exitGameCleanly();
    openModal();
    renderModal();
  }

  function exitGameCleanly() {
    state.matchActive = false;
    document.body.classList.remove('mp-match-active');
    hideLiveHud();
    try {
      if (typeof window.backToSongSelect === 'function') {
        window.backToSongSelect();
      }
    } catch {}
    updateLaunchBtnVisibility();
  }

  // =========================================================================
  // 4. WebSocket Transport
  // =========================================================================
  function wsUrl() {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${proto}//${location.host}/__mp/ws`;
  }

  function clearReconnectTimer() {
    if (state.reconnectTimer) {
      clearTimeout(state.reconnectTimer);
      state.reconnectTimer = null;
    }
  }

  function scheduleSessionReconnect() {
    if (!loadRoomSession()) return;
    if (state.ws && (state.ws.readyState === WebSocket.OPEN || state.ws.readyState === WebSocket.CONNECTING)) return;
    clearReconnectTimer();
    const delays = [700, 1500, 2500, 4000, 5000];
    const delay = delays[Math.min(state.reconnectAttempt, delays.length - 1)];
    state.reconnectAttempt++;
    state.reconnectTimer = setTimeout(() => {
      state.reconnectTimer = null;
      if (document.hidden) return;
      resumeSavedSession(false);
    }, delay);
  }

  function resumeSavedSession(openOnSuccess) {
    const saved = loadRoomSession();
    if (!saved || !saved.code) return false;
    state.resumingSession = true;
    if (saved.playerToken) state.playerToken = saved.playerToken;
    connectWs(() => {
      wsSend({
        type: 'resume_session',
        code: saved.code,
        playerToken: state.playerToken,
        name: saved.name || getSavedName() || 'Player',
        wasHost: !!saved.wasHost,
        settings: saved.settings || null,
      });
      if (openOnSuccess && !state.matchActive) {
        openModal();
        renderModal();
      }
    });
    return true;
  }

  function connectWs(onOpen) {
    clearReconnectTimer();
    if (state.ws && state.ws.readyState === WebSocket.OPEN) {
      if (onOpen) onOpen();
      return;
    }
    if (state.ws && state.ws.readyState === WebSocket.CONNECTING) {
      if (onOpen) state.ws.addEventListener('open', onOpen, { once: true });
      return;
    }

    const ws = new WebSocket(wsUrl());
    state.ws = ws;

    ws.addEventListener('open', () => {
      state.wsConnected = true;
      state.reconnectAttempt = 0;
      state.errorMsg = '';
      // Take 3 quick clock samples on connect for accurate synced countdown
      runClockCalibration();
      renderModal();
      if (onOpen) onOpen();
    });

    ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      handleServerMessage(msg);
    });

    ws.addEventListener('close', (ev) => {
      if (state.ws === ws) state.ws = null;
      state.wsConnected = false;
      if (state.matchActive) {
        // Never abort active gameplay mid-song on momentary network drop; just update badge
        renderLiveHud();
      }
      const hasSaved = !!loadRoomSession();
      if (!hasSaved) {
        state.room = null;
        hideSyncBanner();
      } else if (ev && ev.code !== 4001 && ev.code !== 4002) {
        // Keep room UI intact and auto-reconnect (e.g. mobile multitasking to WhatsApp)
        scheduleSessionReconnect();
      }
      updateLaunchBtnState();
      if (state.modalOpen && (!ev || ev.code !== 4002)) {
        state.errorMsg = hasSaved
          ? 'Menyambung ulang ke room…'
          : 'Koneksi ke server multiplayer terputus.';
        renderModal();
      }
    });

    ws.addEventListener('error', () => {
      if (!loadRoomSession()) {
        state.errorMsg = 'Gagal terhubung ke server multiplayer.';
      }
      if (state.modalOpen) renderModal();
    });
  }

  // Instant reconnect when returning from WhatsApp / background / network recovery
  const tryInstantResume = () => {
    if (document.hidden) return;
    if (!loadRoomSession()) return;
    if (!state.ws || state.ws.readyState !== WebSocket.OPEN) {
      state.reconnectAttempt = 0;
      resumeSavedSession(false);
    }
  };
  document.addEventListener('visibilitychange', tryInstantResume);
  window.addEventListener('online', tryInstantResume);
  window.addEventListener('focus', tryInstantResume);
  window.addEventListener('pageshow', (e) => { if (e.persisted) tryInstantResume(); });

  function wsSend(payload) {
    if (!state.ws || state.ws.readyState !== WebSocket.OPEN) return false;
    try {
      state.ws.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  function runClockCalibration() {
    state.pingSamples = [];
    [0, 180, 380].forEach((delay) => {
      setTimeout(() => {
        wsSend({ type: 'ping', t0: Date.now() });
      }, delay);
    });
  }

  // Periodic light clock resync while in lobby (ws.ping 25s already keeps connection alive)
  setInterval(() => {
    if (state.wsConnected && !state.matchActive) {
      wsSend({ type: 'ping', t0: Date.now() });
    }
  }, 45_000);

  function handleServerMessage(msg) {
    switch (msg.type) {
      case 'welcome':
        state.clientId = msg.clientId;
        if (msg.serverStatus) { state.serverStatus = msg.serverStatus; updateServerStatusBadge(); }
        if (state.modalOpen && !state.room && !state.matchActive) {
          requestPublicRooms(false);
        }
        break;
      case 'public_rooms':
        state.publicRooms = Array.isArray(msg.rooms) ? msg.rooms : [];
        state.publicRoomsLoading = false;
        renderExplorerListDom();
        break;
      case 'session_resumed':
        state.clientId = msg.clientId;
        if (msg.playerToken) state.playerToken = msg.playerToken;
        state.myVotedSongId = msg.myVotedSongId || null;
        state.resumingSession = false;
        state.errorMsg = '';
        if (msg.recreated) {
          pushChat({ sys: true, text: 'Room dipulihkan otomatis dengan kode & settingan sebelumnya.' });
        }
        break;
      case 'my_vote':
        state.myVotedSongId = msg.songId || null;
        if (state.modalOpen) renderModal();
        break;
      case 'session_expired':
        state.resumingSession = false;
        state.room = null;
        state.myVotedSongId = null;
        state.viewingResults = null;
        clearRoomSession();
        hideSyncBanner();
        updateLaunchBtnState();
        if (state.modalOpen) {
          state.errorMsg = 'Sesi room sebelumnya sudah berakhir.';
          renderModal();
        }
        break;
      case 'pong':
        recordClockSample(msg.t0, msg.serverTime);
        if (msg.serverStatus) state.serverStatus = msg.serverStatus;
        if (state.modalOpen) {
          updatePingBadge();
          updateServerStatusBadge();
        }
        break;
      case 'error':
        if (msg.serverStatus) state.serverStatus = msg.serverStatus;
        state.errorMsg = msg.message || 'Terjadi kesalahan.';
        renderModal();
        break;
      case 'afk_disconnected':
        clearReconnectTimer();
        clearRoomSession();
        state.resumingSession = false;
        state.room = null;
        state.myVotedSongId = null;
        state.viewingResults = null;
        state.errorMsg = msg.message || 'Koneksi diputus karena AFK.';
        hideSyncBanner();
        updateLaunchBtnState();
        if (msg.inRoom || state.modalOpen) {
          openModal();
          renderModal();
        }
        break;
      case 'kicked':
        state.room = null;
        state.myVotedSongId = null;
        state.viewingResults = null;
        clearRoomSession();
        state.errorMsg = msg.message || 'Kamu dikeluarkan dari room.';
        if (state.matchActive) exitGameCleanly();
        hideSyncBanner();
        updateLaunchBtnState();
        openModal();
        renderModal();
        break;
      case 'system_notice':
        pushChat({ sys: true, text: msg.text });
        break;
      case 'chat':
        pushChat({ sys: false, fromName: msg.fromName, text: msg.text });
        break;
      case 'room_state':
        if (msg.serverStatus) state.serverStatus = msg.serverStatus;
        state.room = msg.room;
        {
          const meInRoom = msg.room && Array.isArray(msg.room.players)
            ? msg.room.players.find((p) => p.id === state.clientId)
            : null;
          if (meInRoom && !meInRoom.hasVoted) state.myVotedSongId = null;
        }
        state.resumingSession = false;
        state.errorMsg = '';
        saveRoomSession(msg.room);
        updateLaunchBtnState();
        if (state.room && state.room.state === 'loading') {
          updateSyncBannerPlayers();
        }
        if (state.modalOpen) renderModal();
        break;
      case 'match_prepare':
        handleMatchPrepare(msg);
        break;
      case 'match_start':
        handleMatchStart(msg);
        break;
      case 'sb': {
        const playersById = new Map();
        if (state.room && Array.isArray(state.room.players)) {
          state.room.players.forEach((p) => playersById.set(p.id, p.name));
        }
        state.liveRows = (Array.isArray(msg.r) ? msg.r : []).map((row, idx) => ({
          id: row[0],
          name: playersById.get(row[0]) || row[0],
          score: row[1] || 0,
          combo: row[2] || 0,
          acc: row[3] || 0,
          status: STATUS_FROM_CODE[row[4]] || 'playing',
          rank: idx + 1,
        }));
        if (state.matchActive) renderLiveHud();
        else if (state.modalOpen) renderModal();
        break;
      }
      case 'scoreboard':
        state.liveRows = Array.isArray(msg.rows) ? msg.rows : [];
        if (state.matchActive) renderLiveHud();
        else if (state.modalOpen) renderModal();
        break;
      case 'match_complete':
        state.viewingResults = msg;
        state.matchFinishedLocal = false;
        if (state.room) {
          state.room.lastResults = msg;
        }
        if (state.matchActive) {
          exitGameCleanly();
        }
        openModal();
        renderModal();
        break;
      default:
        break;
    }
  }

  function pushChat(entry) {
    state.chatLog.push(entry);
    if (state.chatLog.length > MAX_CHAT) state.chatLog.shift();
    const logEl = document.getElementById('mp-chat-log');
    if (logEl) {
      renderChatInto(logEl);
    }
  }

  // =========================================================================
  // 5. DOM UI Construction (Floating Button, Live HUD, Forfeit, Sync, Modal)
  // =========================================================================
  function el(tag, attrs, text) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const k in attrs) {
        if (k === 'className') node.className = attrs[k];
        else if (k === 'id') node.id = attrs[k];
        else node.setAttribute(k, attrs[k]);
      }
    }
    if (text !== undefined) node.textContent = text;
    return node;
  }

  // Floating Multiplayer Button
  const launchBtn = el('button', { id: 'mp-launch-btn', type: 'button', 'aria-label': 'Multiplayer' });
  launchBtn.appendChild(el('span', { id: 'mp-launch-dot' }));
  const launchLabel = el('span', { id: 'mp-launch-text' }, 'MULTIPLAYER');
  launchBtn.appendChild(launchLabel);
  document.body.appendChild(launchBtn);

  launchBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    unlockAudioFromGesture();
    openModal();
    connectWs();
    renderModal();
  });

  // Safe Forfeit Button + Non-Pausing Confirm
  const forfeitBtn = el('button', { id: 'mp-forfeit-btn', type: 'button' }, '✕ EXIT MATCH');
  document.body.appendChild(forfeitBtn);

  const forfeitConfirm = el('div', { id: 'mp-forfeit-confirm' });
  forfeitConfirm.innerHTML =
    '<div>Keluar dari match? (Lagu tetap berjalan)</div>' +
    '<div class="mp-fc-btns">' +
      '<button type="button" class="mp-fc-yes">Forfeit</button>' +
      '<button type="button" class="mp-fc-no">Lanjut</button>' +
    '</div>';
  document.body.appendChild(forfeitConfirm);

  forfeitBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    forfeitConfirm.classList.toggle('show');
  });
  forfeitConfirm.querySelector('.mp-fc-no').addEventListener('click', (e) => {
    e.stopPropagation();
    hideForfeitConfirm();
  });
  forfeitConfirm.querySelector('.mp-fc-yes').addEventListener('click', (e) => {
    e.stopPropagation();
    forfeitLocalMatch();
  });

  function hideForfeitConfirm() {
    forfeitConfirm.classList.remove('show');
  }

  // Live Scoreboard HUD (strictly pointer-events: none)
  const liveHud = el('div', { id: 'mp-live-hud' });
  const liveHudHeader = el('div', { className: 'mp-hud-header' });
  const liveHudList = el('div', { style: 'display:flex;flex-direction:column;gap:4px;' });
  liveHud.appendChild(liveHudHeader);
  liveHud.appendChild(liveHudList);
  document.body.appendChild(liveHud);

  function showLiveHud() {
    const fair = state.matchSettings && state.matchSettings.fairMode ? 'FAIR' : 'CARDS';
    const nf = state.matchSettings && state.matchSettings.noFail ? 'NO-FAIL' : 'STD';
    liveHudHeader.textContent = `LIVE · ${fair} · ${nf}`;
    liveHud.classList.add('show');
    renderLiveHud();
  }

  function hideLiveHud() {
    liveHud.classList.remove('show');
    liveHudList.textContent = '';
    state.hudElMap.clear();
  }

  function renderLiveHud() {
    if (!state.matchActive) return;
    const rows = state.liveRows;
    const compact = window.innerHeight <= 520 || window.innerWidth <= 720;
    let displayRows = rows;
    if (compact && rows.length > 4) {
      const top = rows.slice(0, 3);
      const me = rows.find((r) => r.id === state.clientId);
      if (me && !top.some((r) => r.id === me.id)) top.push(me);
      displayRows = top;
    }

    const frag = document.createDocumentFragment();
    for (let i = 0; i < displayRows.length; i++) {
      const r = displayRows[i];
      const isMe = r.id === state.clientId;
      const cls = 'mp-hud-row' + (isMe ? ' me' : '') + (r.status === 'failed' ? ' failed' : '') + (r.status === 'forfeited' ? ' forfeited' : '');
      const rowEl = el('div', { className: cls });
      rowEl.appendChild(el('div', { className: 'mp-hud-rank' }, '#' + (r.rank || i + 1)));
      rowEl.appendChild(el('div', { className: 'mp-hud-name' }, r.name));
      const scBox = el('div', { className: 'mp-hud-score' });
      scBox.appendChild(document.createTextNode(Number(r.score || 0).toLocaleString('en-US')));
      const subText = r.status === 'forfeited'
        ? 'OUT'
        : r.status === 'failed'
          ? 'FAIL'
          : `${r.combo || 0}x · ${Number(r.acc || 0).toFixed(0)}%`;
      scBox.appendChild(el('span', { className: 'mp-hud-sub' }, subText));
      rowEl.appendChild(scBox);
      frag.appendChild(rowEl);
    }
    liveHudList.textContent = '';
    liveHudList.appendChild(frag);
  }

  // Sync Loading Barrier Overlay + Lightweight Cover Roulette Animation
  const syncBanner = el('div', { id: 'mp-sync-banner' });
  syncBanner.innerHTML =
    '<div class="mp-sync-box">' +
      '<div class="mp-sync-title" id="mp-sync-title">MEMILIH LAGU…</div>' +
      '<div class="mp-sync-reason" id="mp-sync-reason" style="display:none"></div>' +
      '<div class="mp-roulette-stage">' +
        '<div class="mp-roulette-frame" id="mp-roulette-frame">' +
          '<div class="mp-roulette-fallback">♪</div>' +
          '<img class="mp-roulette-img" id="mp-roulette-img" alt="" decoding="async">' +
        '</div>' +
        '<div class="mp-roulette-name" id="mp-roulette-name"></div>' +
        '<div class="mp-roulette-artist" id="mp-roulette-artist"></div>' +
      '</div>' +
      '<div class="mp-sync-list" id="mp-sync-players"></div>' +
      '<button type="button" class="mp-btn red sm" id="mp-sync-cancel">Batal / Keluar</button>' +
    '</div>';
  document.body.appendChild(syncBanner);
  syncBanner.querySelector('#mp-sync-cancel').addEventListener('click', () => forfeitLocalMatch());

  const syncTitleEl = syncBanner.querySelector('#mp-sync-title');
  const syncReasonEl = syncBanner.querySelector('#mp-sync-reason');
  const rouletteFrameEl = syncBanner.querySelector('#mp-roulette-frame');
  const rouletteImgEl = syncBanner.querySelector('#mp-roulette-img');
  const rouletteNameEl = syncBanner.querySelector('#mp-roulette-name');
  const rouletteArtistEl = syncBanner.querySelector('#mp-roulette-artist');

  function formatVoteReason(vr) {
    if (!vr || !vr.reason) return '';
    if (vr.reason === 'unanimous') return `🗳️ PILIHAN BULAT (${vr.totalVotes}/${vr.totalVotes} suara)`;
    if (vr.reason === 'majority') return `🗳️ MENANG VOTING (${vr.topCount}/${vr.totalVotes} suara)`;
    if (vr.reason === 'tie_breaker') return `⚖️ VOTING SERI (${vr.topCount} suara) · DIPILIH SISTEM`;
    if (vr.reason === 'all_different') return '🎲 SEMUA PILIHAN BEDA · DIPILIH SISTEM';
    if (vr.reason === 'solo') return '♪ LAGU PILIHANMU';
    return '';
  }

  function paintRouletteCard(song, locked) {
    if (!song) return;
    if (song.cover) {
      rouletteImgEl.style.display = 'block';
      if (rouletteImgEl.getAttribute('src') !== song.cover) {
        rouletteImgEl.setAttribute('src', song.cover);
      }
    } else {
      rouletteImgEl.style.display = 'none';
    }
    rouletteNameEl.textContent = song.title || song.id || '';
    rouletteArtistEl.textContent = song.artist || '';
    rouletteFrameEl.classList.remove('tick', 'locked');
    void rouletteFrameEl.offsetWidth;
    rouletteFrameEl.classList.add(locked ? 'locked' : 'tick');
  }

  function showSyncBannerWithRoulette(winnerSong, voteResult) {
    const myTok = ++state.rouletteToken;
    const poolIds = voteResult && Array.isArray(voteResult.pool) ? voteResult.pool : [];
    const poolSongs = poolIds.map((id) => findSongById(id)).filter(Boolean);
    const shouldSpin = poolSongs.length >= 2;

    updateSyncBannerPlayers();
    syncBanner.classList.add('show');

    if (!shouldSpin || !winnerSong) {
      syncTitleEl.textContent = 'LAGU TERPILIH!';
      const reasonText = formatVoteReason(voteResult);
      syncReasonEl.textContent = reasonText;
      syncReasonEl.style.display = reasonText ? 'inline-block' : 'none';
      paintRouletteCard(winnerSong, true);
      return new Promise((resolve) => setTimeout(resolve, 650));
    }

    syncTitleEl.textContent = 'SISTEM MEMILIH LAGU…';
    syncReasonEl.style.display = 'none';

    // Decelerating tick schedule (~1.6s spin + 0.7s locked reveal = ~2.3s total, runs in parallel with preload)
    const delays = [75, 85, 95, 110, 125, 145, 175, 210, 255, 310];
    let idx = Math.floor(Math.random() * poolSongs.length);

    return new Promise((resolve) => {
      let step = 0;
      const nextTick = () => {
        if (myTok !== state.rouletteToken) { resolve(); return; }
        if (step < delays.length) {
          // Ensure final pre-lock tick isn't identical to winner so the lock-in visually snaps
          let candidate = poolSongs[idx % poolSongs.length];
          if (step === delays.length - 1 && candidate.id === winnerSong.id && poolSongs.length > 1) {
            idx++;
            candidate = poolSongs[idx % poolSongs.length];
          }
          paintRouletteCard(candidate, false);
          try { if (typeof UI_SND !== 'undefined' && UI_SND && UI_SND.chip) UI_SND.chip(step % 4); } catch {}
          idx++;
          const wait = delays[step++];
          setTimeout(nextTick, wait);
          return;
        }
        // Lock onto winning song!
        syncTitleEl.textContent = 'LAGU TERPILIH!';
        const reasonText = formatVoteReason(voteResult);
        syncReasonEl.textContent = reasonText;
        syncReasonEl.style.display = reasonText ? 'inline-block' : 'none';
        paintRouletteCard(winnerSong, true);
        try { if (typeof UI_SND !== 'undefined' && UI_SND && UI_SND.ok) UI_SND.ok(); } catch {}
        setTimeout(() => resolve(), 700);
      };
      nextTick();
    });
  }

  function updateSyncBannerPlayers() {
    const list = syncBanner.querySelector('#mp-sync-players');
    if (!list || !state.room) return;
    list.textContent = '';
    state.room.players.forEach((p) => {
      const badge = el('span', { className: 'mp-pill ' + (p.loaded ? 'ok' : 'warn') }, `${p.name}: ${p.loaded ? 'SIAP ✓' : 'Loading…'}`);
      list.appendChild(badge);
    });
  }

  function hideSyncBanner() {
    state.rouletteToken++;
    rouletteFrameEl.classList.remove('tick', 'locked');
    syncBanner.classList.remove('show');
  }

  // Main Multiplayer Modal
  const modal = el('div', { id: 'mp-modal' });
  const modalCard = el('div', { className: 'mp-card' });
  const modalTop = el('div', { className: 'mp-top' });
  const modalTitle = el('h2', { className: 'mp-title' }, 'MULTIPLAYER');
  const modalClose = el('button', { className: 'mp-close', type: 'button', 'aria-label': 'Close' }, '×');
  modalTop.appendChild(modalTitle);
  modalTop.appendChild(modalClose);

  const modalBody = el('div', { className: 'mp-body' });
  const modalFooter = el('div', { className: 'mp-footer' });

  modalCard.appendChild(modalTop);
  modalCard.appendChild(modalBody);
  modalCard.appendChild(modalFooter);
  modal.appendChild(modalCard);
  document.body.appendChild(modal);

  modalClose.addEventListener('click', closeModal);
  modal.addEventListener('click', (e) => {
    if (e.target === modal) closeModal();
  });

  function openModal() {
    state.modalOpen = true;
    modal.classList.add('show');
  }

  function closeModal() {
    state.modalOpen = false;
    state.songPickerOpen = false;
    modal.classList.remove('show');
  }

  // Capture-phase keyboard isolation: zero cost when modal is closed, full input safety when open
  document.addEventListener('keydown', (e) => {
    if (state.modalOpen) {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeModal();
        return;
      }
      e.stopPropagation();
      return;
    }
    // During active match, Escape toggles non-pausing forfeit confirmation instead of pausing game
    if (state.matchActive && e.code === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      forfeitConfirm.classList.toggle('show');
    }
  }, true);

  function updateLaunchBtnState() {
    if (state.room) {
      launchBtn.classList.add('in-room');
      launchLabel.textContent = `ROOM ${state.room.code} (${state.room.players.length})`;
    } else {
      launchBtn.classList.remove('in-room');
      launchLabel.textContent = 'MULTIPLAYER';
    }
    updateLaunchBtnVisibility();
  }

  function updateLaunchBtnVisibility() {
    const gameEl = document.getElementById('game');
    const inGameScreen = !!(gameEl && gameEl.style.display !== 'none');
    launchBtn.classList.toggle('mp-hidden', state.matchActive || inGameScreen);
  }

  // Watch #game visibility to hide floating button whenever player enters singleplayer or multiplayer gameplay
  const gameElRef = document.getElementById('game');
  if (gameElRef && window.MutationObserver) {
    new MutationObserver(updateLaunchBtnVisibility).observe(gameElRef, { attributes: true, attributeFilter: ['style'] });
  }
  updateLaunchBtnVisibility();

  // Watch native #option-overlay so closing Game Settings automatically returns user to MP Modal
  const nativeOptionEl = document.getElementById('option-overlay');
  if (nativeOptionEl && window.MutationObserver) {
    new MutationObserver(() => {
      const shown = nativeOptionEl.classList.contains('show');
      if (!shown && state.reopenAfterOptions && !state.matchActive) {
        state.reopenAfterOptions = false;
        openModal();
        renderModal();
      }
    }).observe(nativeOptionEl, { attributes: true, attributeFilter: ['class'] });
  }

  function openGameSettingsFromMp() {
    unlockAudioFromGesture();
    if (typeof window.openOptions !== 'function') return;
    state.reopenAfterOptions = true;
    closeModal();
    window.openOptions();
  }

  function readLocalOptions() {
    try {
      if (typeof OPT !== 'object' || !OPT) return null;
      const spd = typeof window.effSpeed === 'function' ? window.effSpeed() : OPT.speed;
      const isPhone = typeof PHONE_FX !== 'undefined' && !!PHONE_FX;
      const keys = (!isPhone && Array.isArray(OPT.keys) && typeof window.keyLabel === 'function')
        ? OPT.keys.map((k) => window.keyLabel(k)).join(' ')
        : '';
      return {
        speed: Number(spd) || 4,
        musicPct: Math.round((OPT.music ?? 1) * 100),
        sfxPct: Math.round((OPT.sfx ?? 1) * 100),
        gfx: !!OPT.gfx,
        keys,
      };
    } catch {
      return null;
    }
  }

  function adjustLocalSpeed(delta) {
    try {
      if (typeof OPT !== 'object' || !OPT) return;
      const minS = typeof SPEED_MIN === 'number' ? SPEED_MIN : 0;
      const maxS = typeof SPEED_MAX === 'number' ? SPEED_MAX : 10;
      const maxE = typeof EXTRA_MAX === 'number' ? EXTRA_MAX : 10;
      const cur = (OPT.speed || 0) + (OPT.speed >= maxS ? (OPT.extra || 0) : 0);
      const next = Math.max(minS, Math.min(maxS + maxE, Math.round((cur + delta) * 2) / 2));
      if (next <= maxS) {
        OPT.speed = next;
        OPT.extra = 0;
      } else {
        OPT.speed = maxS;
        OPT.extra = Math.round((next - maxS) * 2) / 2;
      }
      if (typeof approachFor === 'function' && typeof effSpeed === 'function') {
        APPROACH_TIME = approachFor(effSpeed());
      }
      if (typeof saveOpt === 'function') saveOpt();
      if (typeof syncOptions === 'function') syncOptions();
      renderModal();
    } catch {}
  }

  function toggleLocalGfx() {
    try {
      if (typeof OPT !== 'object' || !OPT) return;
      OPT.gfx = !OPT.gfx;
      if (typeof saveOpt === 'function') saveOpt();
      if (typeof syncOptions === 'function') syncOptions();
      if (typeof applyGfx === 'function') applyGfx();
      renderModal();
    } catch {}
  }

  function buildGameSettingsPanel() {
    const info = readLocalOptions();
    if (!info) return null;
    const panel = el('div', { className: 'mp-panel' });
    panel.appendChild(el('div', { className: 'mp-label' }, 'Settingan Game Kamu (Berlaku Sebelum Match)'));

    const bar = el('div', { className: 'mp-opt-bar' });
    const chips = el('div', { className: 'mp-opt-chips' });

    // Quick Note Speed Stepper
    const spdChip = el('span', { className: 'mp-opt-chip' });
    spdChip.appendChild(document.createTextNode('Speed '));
    const minusBtn = el('button', { className: 'mp-step-btn', type: 'button', 'aria-label': 'Kurangi Speed' }, '−');
    minusBtn.addEventListener('click', () => adjustLocalSpeed(-0.5));
    const spdVal = el('strong', { style: 'min-width:2.2em;text-align:center;' }, info.speed.toFixed(1));
    const plusBtn = el('button', { className: 'mp-step-btn', type: 'button', 'aria-label': 'Tambah Speed' }, '+');
    plusBtn.addEventListener('click', () => adjustLocalSpeed(0.5));
    spdChip.appendChild(minusBtn);
    spdChip.appendChild(spdVal);
    spdChip.appendChild(plusBtn);
    chips.appendChild(spdChip);

    // Quick GFX toggle
    const gfxBtn = el('button', { className: 'mp-opt-chip clickable', type: 'button' }, `GFX: ${info.gfx ? 'ON' : 'OFF'}`);
    gfxBtn.addEventListener('click', toggleLocalGfx);
    chips.appendChild(gfxBtn);

    chips.appendChild(el('span', { className: 'mp-opt-chip' }, `Music ${info.musicPct}% · SFX ${info.sfxPct}%`));
    if (info.keys) {
      chips.appendChild(el('span', { className: 'mp-opt-chip' }, `Keys: ${info.keys}`));
    }

    bar.appendChild(chips);

    const fullBtn = el('button', { className: 'mp-btn blue sm', type: 'button' }, '⚙ Atur Lengkap');
    fullBtn.addEventListener('click', openGameSettingsFromMp);
    bar.appendChild(fullBtn);

    panel.appendChild(bar);
    return panel;
  }

  // =========================================================================
  // 6. Modal Views (Home / Lobby / Waiting / Podium Results)
  // =========================================================================
  function getSavedName() {
    try { return localStorage.getItem(LS_MP_NAME) || ''; } catch { return ''; }
  }
  function setSavedName(name) {
    try { localStorage.setItem(LS_MP_NAME, name); } catch {}
  }

  function updatePingBadge() {
    const badge = document.getElementById('mp-ping-badge');
    if (badge) {
      badge.textContent = state.wsConnected ? `ONLINE · ${state.rttMs}ms` : 'OFFLINE';
      badge.className = 'mp-pill ' + (state.wsConnected ? 'ok' : 'warn');
    }
  }

  function formatServerStatus(s) {
    if (!s) return { text: 'Server: …', cls: 'mp-pill' };
    const label = s.status === 'full' ? 'Penuh' : s.status === 'busy' ? 'Sibuk' : 'Normal';
    const tone = s.status === 'full' ? 'danger' : s.status === 'busy' ? 'warn' : 'ok';
    return {
      text: `Server: ${s.players}/${s.maxPlayers} · ${label}`,
      cls: 'mp-pill ' + tone,
    };
  }

  function updateServerStatusBadge() {
    const badge = document.getElementById('mp-srv-badge');
    if (!badge) return;
    const f = formatServerStatus(state.serverStatus);
    badge.textContent = f.text;
    badge.className = f.cls;
  }

  function renderChatInto(logEl) {
    logEl.textContent = '';
    if (!state.chatLog.length) {
      logEl.appendChild(el('div', { className: 'mp-chat-sys' }, 'Belum ada pesan di room.'));
      return;
    }
    state.chatLog.forEach((m) => {
      if (m.sys) {
        logEl.appendChild(el('div', { className: 'mp-chat-sys' }, m.text));
      } else {
        const line = el('div');
        const b = el('strong', null, m.fromName + ': ');
        line.appendChild(b);
        line.appendChild(document.createTextNode(m.text));
        logEl.appendChild(line);
      }
    });
    logEl.scrollTop = logEl.scrollHeight;
  }

  function renderModal() {
    if (!state.modalOpen) return;
    modalBody.textContent = '';
    modalFooter.textContent = '';

    // Status Bar
    const statusBar = el('div', { className: 'mp-status-bar' });
    const pingBadge = el('span', {
      id: 'mp-ping-badge',
      className: 'mp-pill ' + (state.wsConnected ? 'ok' : 'warn'),
    }, state.wsConnected ? `ONLINE · ${state.rttMs}ms` : 'CONNECTING…');
    statusBar.appendChild(pingBadge);
    const srvFmt = formatServerStatus(state.serverStatus);
    statusBar.appendChild(el('span', { id: 'mp-srv-badge', className: srvFmt.cls }, srvFmt.text));
    modalBody.appendChild(statusBar);

    if (state.errorMsg) {
      modalBody.appendChild(el('div', { className: 'mp-error' }, state.errorMsg));
    }

    if (state.viewingResults) {
      renderResultsView(state.viewingResults);
    } else if (!state.room) {
      renderHomeView();
    } else if (state.room.state === 'playing' && state.matchFinishedLocal) {
      renderWaitingView();
    } else {
      renderLobbyView();
    }
  }

  function requestPublicRooms(force) {
    if (state.room || state.matchActive) return;
    const now = Date.now();
    if (!force && now - state.lastExplorerFetchAt < 1500) return;
    state.lastExplorerFetchAt = now;
    state.publicRoomsLoading = true;
    renderExplorerListDom();
    connectWs(() => {
      wsSend({ type: 'list_rooms' });
    });
  }

  function renderExplorerListDom() {
    const box = document.getElementById('mp-explorer-list');
    if (!box) return;
    box.textContent = '';

    if (state.publicRoomsLoading && !state.publicRooms) {
      box.appendChild(el('div', { className: 'mp-explorer-empty' }, 'Memuat room publik…'));
      return;
    }

    const rooms = Array.isArray(state.publicRooms) ? state.publicRooms : [];
    if (!rooms.length) {
      box.appendChild(el('div', { className: 'mp-explorer-empty' }, 'Belum ada room publik aktif. Buat room publik baru atau gabung lewat kode!'));
      return;
    }

    rooms.forEach((r) => {
      const row = el('div', { className: 'mp-explorer-row' });
      const info = el('div', { className: 'mp-explorer-info' });
      info.appendChild(el('div', { className: 'mp-explorer-title' }, r.n || `Room ${r.h}`));

      const meta = el('div', { className: 'mp-explorer-meta' });
      meta.appendChild(el('span', null, `Host: ${r.h}`));
      meta.appendChild(el('span', null, `· ${r.p}/${r.m}`));
      meta.appendChild(el('span', null, r.f ? '· Fair' : '· Cards'));
      if (r.nf) meta.appendChild(el('span', null, '· No-Fail'));
      meta.appendChild(el('span', null, r.s === 0 ? '· Lobby' : '· Main'));
      info.appendChild(meta);
      row.appendChild(info);

      const canJoin = r.s === 0 && r.p < r.m;
      const btn = el(
        'button',
        { className: 'mp-btn ' + (canJoin ? 'green' : 'gray') + ' sm', type: 'button' },
        r.s !== 0 ? 'MAIN' : (r.p >= r.m ? 'PENUH' : 'GABUNG')
      );
      btn.disabled = !canJoin;
      btn.addEventListener('click', () => {
        unlockAudioFromGesture();
        const nameEl = document.getElementById('mp-home-name');
        const nick = (nameEl && nameEl.value.trim()) || getSavedName() || 'Player';
        setSavedName(nick);
        state.pendingInviteCode = '';
        state.chatLog = [];
        connectWs(() => {
          wsSend({ type: 'join_room', code: r.c, name: nick, playerToken: state.playerToken });
        });
      });
      row.appendChild(btn);
      box.appendChild(row);
    });
  }

  function renderHomeView() {
    modalTitle.textContent = 'JEKETI MULTIPLAYER';

    const namePanel = el('div', { className: 'mp-panel' });
    namePanel.appendChild(el('div', { className: 'mp-label' }, 'Nickname Pemain'));
    const nameInput = el('input', {
      id: 'mp-home-name',
      className: 'mp-input',
      type: 'text',
      maxlength: '12',
      placeholder: 'Contoh: WotaPro48',
      value: getSavedName(),
    });
    namePanel.appendChild(nameInput);
    modalBody.appendChild(namePanel);

    const grid = el('div', { className: 'mp-grid-2' });

    // Create Room card
    const createPanel = el('div', { className: 'mp-panel' });
    createPanel.appendChild(el('div', { className: 'mp-label' }, 'Buat Room Baru'));
    const roomNameInput = el('input', {
      className: 'mp-input',
      type: 'text',
      maxlength: '24',
      placeholder: 'Nama Room (opsional)',
    });
    const pubLbl = el('label', { className: 'mp-toggle' });
    const pubChk = el('input', { type: 'checkbox' });
    pubChk.checked = true;
    pubLbl.appendChild(pubChk);
    pubLbl.appendChild(document.createTextNode('Room Publik (Room Explorer)'));
    const createBtn = el('button', { className: 'mp-btn primary', type: 'button' }, 'BUAT ROOM');
    createBtn.addEventListener('click', () => {
      unlockAudioFromGesture();
      const nick = nameInput.value.trim() || 'Host';
      setSavedName(nick);
      state.chatLog = [];
      connectWs(() => {
        const firstSong = getSongs()[0];
        wsSend({
          type: 'create_room',
          name: nick,
          roomName: roomNameInput.value.trim(),
          isPublic: pubChk.checked,
          playerToken: state.playerToken,
          songId: firstSong ? firstSong.id : 'ayo_senyumlah',
          fairMode: true,
          noFail: true,
        });
      });
    });
    createPanel.appendChild(roomNameInput);
    createPanel.appendChild(pubLbl);
    createPanel.appendChild(createBtn);

    // Join Room card
    const joinPanel = el('div', { className: 'mp-panel' });
    joinPanel.appendChild(el('div', { className: 'mp-label' }, 'Gabung Pakai Kode'));
    const codeInput = el('input', {
      className: 'mp-input code',
      type: 'text',
      maxlength: '8',
      placeholder: 'KODE ROOM',
      value: state.pendingInviteCode || '',
    });
    const joinBtn = el('button', { className: 'mp-btn green', type: 'button' }, 'GABUNG');
    const doJoin = () => {
      unlockAudioFromGesture();
      const code = codeInput.value.trim().toUpperCase();
      if (!code) {
        state.errorMsg = 'Masukkan kode room terlebih dahulu.';
        renderModal();
        return;
      }
      const nick = nameInput.value.trim() || 'Player';
      setSavedName(nick);
      state.pendingInviteCode = '';
      state.chatLog = [];
      connectWs(() => {
        wsSend({ type: 'join_room', code, name: nick, playerToken: state.playerToken });
      });
    };
    joinBtn.addEventListener('click', doJoin);
    codeInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') doJoin(); });

    joinPanel.appendChild(codeInput);
    joinPanel.appendChild(joinBtn);

    grid.appendChild(createPanel);
    grid.appendChild(joinPanel);
    modalBody.appendChild(grid);

    // Room Explorer (On-demand Public Rooms — zero polling during gameplay!)
    const explorerPanel = el('div', { className: 'mp-panel' });
    const explorerHead = el('div', { className: 'mp-explorer-head' });
    explorerHead.appendChild(el('div', { className: 'mp-label' }, 'Room Explorer (Publik)'));
    const refreshBtn = el('button', { className: 'mp-btn blue sm', type: 'button' }, '🔄 Refresh');
    refreshBtn.addEventListener('click', () => requestPublicRooms(true));
    explorerHead.appendChild(refreshBtn);
    explorerPanel.appendChild(explorerHead);

    const explorerList = el('div', { id: 'mp-explorer-list', className: 'mp-explorer-list' });
    explorerPanel.appendChild(explorerList);
    modalBody.appendChild(explorerPanel);
    renderExplorerListDom();
    if (state.wsConnected && Date.now() - state.lastExplorerFetchAt > 4000) {
      requestPublicRooms(false);
    }

    const settingsPanel = buildGameSettingsPanel();
    if (settingsPanel) modalBody.appendChild(settingsPanel);

    modalFooter.appendChild(el('span', { style: 'font-size:12px;opacity:.7;' }, 'Skor multiplayer tidak dikirim ke leaderboard global resmi.'));
    const closeB = el('button', { className: 'mp-btn gray sm', type: 'button' }, 'Tutup');
    closeB.addEventListener('click', closeModal);
    modalFooter.appendChild(closeB);
  }

  function renderLobbyView() {
    const room = state.room;
    const isHost = room.hostId === state.clientId;
    const me = room.players.find((p) => p.id === state.clientId);
    const myVotedId = (me && me.hasVoted && state.myVotedSongId) ? state.myVotedSongId : null;
    const mySong = myVotedId ? findSongById(myVotedId) : null;

    modalTitle.textContent = `LOBBY · ${room.code}`;

    // Room Code + Share Link
    const codeBox = el('div', { className: 'mp-code-box' });
    const left = el('div');
    const visText = room.settings.isPublic ? '🌐 PUBLIK' : '🔒 PRIVAT';
    const titlePrefix = room.settings.roomName ? `${room.settings.roomName} · ` : '';
    left.appendChild(el('div', { className: 'mp-label' }, `${titlePrefix}${visText}`));
    left.appendChild(el('div', { className: 'mp-code-val' }, room.code));
    codeBox.appendChild(left);

    const shareRow = el('div', { className: 'mp-row' });
    const copyCodeBtn = el('button', { className: 'mp-btn blue sm', type: 'button' }, 'Copy Kode');
    copyCodeBtn.addEventListener('click', () => copyText(room.code, copyCodeBtn, 'Copied!'));
    const copyLinkBtn = el('button', { className: 'mp-btn primary sm', type: 'button' }, 'Copy Link Invite');
    copyLinkBtn.addEventListener('click', () => {
      const inviteUrl = `${location.origin}/?room=${encodeURIComponent(room.code)}`;
      copyText(inviteUrl, copyLinkBtn, 'Link Copied!');
    });
    shareRow.appendChild(copyCodeBtn);
    shareRow.appendChild(copyLinkBtn);
    if (room.lastResults) {
      const lastResBtn = el('button', { className: 'mp-btn gray sm', type: 'button' }, '🏆 Hasil Terakhir');
      lastResBtn.addEventListener('click', () => {
        state.viewingResults = room.lastResults;
        renderModal();
      });
      shareRow.appendChild(lastResBtn);
    }
    codeBox.appendChild(shareRow);
    modalBody.appendChild(codeBox);

    // Per-Player Song Voting & Match Rules Panel
    const songPanel = el('div', { className: 'mp-panel' });
    songPanel.appendChild(el('div', { className: 'mp-label' }, 'Voting Lagu Kamu (Wajib Pilih Sebelum Mulai)'));

    const preview = el('div', { className: 'mp-song-preview' });
    if (mySong && mySong.cover) {
      preview.appendChild(el('img', { className: 'mp-song-cover', src: mySong.cover, alt: '' }));
    }
    const meta = el('div', { className: 'mp-song-meta' });
    meta.appendChild(el('div', { className: 'mp-song-title' }, mySong ? mySong.title : 'Belum memilih lagu'));
    meta.appendChild(el('div', { className: 'mp-song-artist' }, mySong ? mySong.artist : 'Klik Pilih Lagu atau Acak di samping'));
    preview.appendChild(meta);

    const voteActions = el('div', { className: 'mp-row' });
    const pickBtn = el('button', { className: 'mp-btn ' + (mySong ? 'blue' : 'primary') + ' sm', type: 'button' }, state.songPickerOpen ? 'Tutup List' : (mySong ? 'Ganti Lagu' : 'Pilih Lagu'));
    pickBtn.addEventListener('click', () => {
      unlockAudioFromGesture();
      state.songPickerOpen = !state.songPickerOpen;
      renderModal();
    });
    const randBtn = el('button', { className: 'mp-btn gray sm', type: 'button', title: 'Pilih lagu acak' }, '🎲 Acak');
    randBtn.addEventListener('click', () => {
      unlockAudioFromGesture();
      const all = getSongs();
      if (!all.length) return;
      const pick = all[Math.floor(Math.random() * all.length)];
      if (pick && pick.id) {
        state.songPickerOpen = false;
        wsSend({ type: 'vote_song', songId: pick.id });
      }
    });
    voteActions.appendChild(pickBtn);
    voteActions.appendChild(randBtn);
    preview.appendChild(voteActions);
    songPanel.appendChild(preview);

    // Song Picker (Available to ALL players for voting)
    if (state.songPickerOpen) {
      const picker = el('div', { className: 'mp-song-picker open' });
      const searchIn = el('input', {
        className: 'mp-input',
        type: 'text',
        placeholder: 'Cari dari 93 lagu JKT48…',
        value: state.songSearch,
      });
      const listEl = el('div', { className: 'mp-song-list' });

      const paintList = () => {
        const q = state.songSearch.trim().toLowerCase();
        listEl.textContent = '';
        getSongs()
          .filter((s) => !q || (s.title + ' ' + s.artist).toLowerCase().includes(q))
          .forEach((s) => {
            const item = el('div', { className: 'mp-song-item' + (s.id === myVotedId ? ' selected' : '') });
            item.appendChild(el('span', null, s.title));
            item.appendChild(el('span', { style: 'font-size:11px;opacity:.65;' }, s.artist));
            item.addEventListener('click', () => {
              state.songPickerOpen = false;
              wsSend({ type: 'vote_song', songId: s.id });
            });
            listEl.appendChild(item);
          });
      };
      searchIn.addEventListener('input', () => {
        state.songSearch = searchIn.value;
        paintList();
      });
      paintList();
      picker.appendChild(searchIn);
      picker.appendChild(listEl);
      songPanel.appendChild(picker);
    }

    // Secret Ballot Progress (never reveals other players' song choices)
    const votedCount = typeof room.votedCount === 'number'
      ? room.votedCount
      : room.players.filter((p) => p.hasVoted).length;
    const tallyBox = el('div', { className: 'mp-vote-tally' });
    tallyBox.appendChild(el(
      'span',
      { className: 'mp-vote-chip' + (votedCount === room.players.length && room.players.length > 0 ? ' leading' : '') },
      `🗳️ ${votedCount}/${room.players.length} pemain sudah memilih lagu`
    ));
    songPanel.appendChild(tallyBox);
    songPanel.appendChild(el('div', { className: 'mp-vote-note' }, 'Pilihan pemain lain dirahasiakan sampai match dimulai. Suara terbanyak menang; jika semua beda/seri, sistem memilihkan acak.'));

    // Rule Toggles (Host controlled)
    const rulesRow = el('div', { className: 'mp-row' });

    const pubRoomLbl = el('label', { className: 'mp-toggle' });
    const pubRoomChk = el('input', { type: 'checkbox' });
    pubRoomChk.checked = !!room.settings.isPublic;
    pubRoomChk.disabled = !isHost;
    pubRoomChk.addEventListener('change', () => wsSend({ type: 'update_settings', isPublic: pubRoomChk.checked }));
    pubRoomLbl.appendChild(pubRoomChk);
    pubRoomLbl.appendChild(document.createTextNode('Room Publik'));

    const fairLbl = el('label', { className: 'mp-toggle' });
    const fairChk = el('input', { type: 'checkbox' });
    fairChk.checked = !!room.settings.fairMode;
    fairChk.disabled = !isHost;
    fairChk.addEventListener('change', () => wsSend({ type: 'update_settings', fairMode: fairChk.checked }));
    fairLbl.appendChild(fairChk);
    fairLbl.appendChild(document.createTextNode('Fair Mode (Tanpa Bonus Kartu)'));

    const nfLbl = el('label', { className: 'mp-toggle' });
    const nfChk = el('input', { type: 'checkbox' });
    nfChk.checked = !!room.settings.noFail;
    nfChk.disabled = !isHost;
    nfChk.addEventListener('change', () => wsSend({ type: 'update_settings', noFail: nfChk.checked }));
    nfLbl.appendChild(nfChk);
    nfLbl.appendChild(document.createTextNode('No-Fail (Tetap Main Sampai Habis)'));

    const maxLbl = el('label', { className: 'mp-toggle' });
    maxLbl.appendChild(document.createTextNode('Maks Pemain:'));
    const maxSel = el('select', { className: 'mp-select' });
    for (let n = Math.max(2, room.players.length); n <= 8; n++) {
      const opt = el('option', { value: String(n) }, String(n));
      if (n === room.settings.maxPlayers) opt.selected = true;
      maxSel.appendChild(opt);
    }
    maxSel.disabled = !isHost;
    maxSel.addEventListener('change', () => wsSend({ type: 'update_settings', maxPlayers: Number(maxSel.value) }));
    maxLbl.appendChild(maxSel);

    rulesRow.appendChild(pubRoomLbl);
    rulesRow.appendChild(fairLbl);
    rulesRow.appendChild(nfLbl);
    rulesRow.appendChild(maxLbl);
    songPanel.appendChild(rulesRow);
    modalBody.appendChild(songPanel);

    const localSettingsPanel = buildGameSettingsPanel();
    if (localSettingsPanel) modalBody.appendChild(localSettingsPanel);

    // Players Panel
    const playersPanel = el('div', { className: 'mp-panel' });
    playersPanel.appendChild(el('div', { className: 'mp-label' }, `Pemain (${room.players.length}/${room.settings.maxPlayers})`));
    const pList = el('div', { className: 'mp-players' });
    room.players.forEach((p) => {
      const row = el('div', { className: 'mp-player-row' + (p.id === state.clientId ? ' me' : '') });
      const leftSide = el('div', { className: 'mp-row' });
      leftSide.appendChild(el('span', null, p.name + (p.id === state.clientId ? ' (Kamu)' : '')));
      if (p.isHost) leftSide.appendChild(el('span', { className: 'mp-badge host' }, 'HOST'));
      if (p.id === state.clientId) {
        leftSide.appendChild(el(
          'span',
          { className: 'mp-player-vote' + (mySong ? '' : ' empty') },
          mySong ? `♪ ${mySong.title}` : 'Belum pilih lagu'
        ));
      } else {
        leftSide.appendChild(el(
          'span',
          { className: 'mp-player-vote' + (p.hasVoted ? '' : ' empty') },
          p.hasVoted ? 'Sudah pilih lagu ✓' : 'Belum pilih lagu'
        ));
      }
      row.appendChild(leftSide);

      const rightSide = el('div', { className: 'mp-row' });
      if (p.connected === false) {
        rightSide.appendChild(el('span', { className: 'mp-badge offline' }, 'OFFLINE'));
      } else {
        rightSide.appendChild(el('span', { className: 'mp-badge ' + (p.ready ? 'ready' : 'wait') }, p.ready ? 'READY' : 'BELUM READY'));
      }
      if (isHost && p.id !== state.clientId) {
        const kickBtn = el('button', { className: 'mp-btn red sm', type: 'button' }, 'Kick');
        kickBtn.addEventListener('click', () => wsSend({ type: 'kick_player', targetId: p.id }));
        rightSide.appendChild(kickBtn);
      }
      row.appendChild(rightSide);
      pList.appendChild(row);
    });
    playersPanel.appendChild(pList);
    modalBody.appendChild(playersPanel);

    // Lobby Chat
    const chatPanel = el('div', { className: 'mp-panel' });
    chatPanel.appendChild(el('div', { className: 'mp-label' }, 'Obrolan Lobby'));
    const chatLogEl = el('div', { id: 'mp-chat-log', className: 'mp-chat-log' });
    renderChatInto(chatLogEl);
    const chatForm = el('form', { className: 'mp-chat-form' });
    const chatInput = el('input', { className: 'mp-input', type: 'text', maxlength: '120', placeholder: 'Ketik pesan…' });
    const chatSend = el('button', { className: 'mp-btn blue sm', type: 'submit' }, 'Kirim');
    chatForm.addEventListener('submit', (e) => {
      e.preventDefault();
      const txt = chatInput.value.trim();
      if (!txt) return;
      wsSend({ type: 'chat', text: txt });
      chatInput.value = '';
    });
    chatForm.appendChild(chatInput);
    chatForm.appendChild(chatSend);
    chatPanel.appendChild(chatLogEl);
    chatPanel.appendChild(chatForm);
    modalBody.appendChild(chatPanel);

    // Footer Actions
    const leaveBtn = el('button', { className: 'mp-btn red sm', type: 'button' }, 'Keluar Room');
    leaveBtn.addEventListener('click', () => {
      clearRoomSession();
      wsSend({ type: 'leave_room' });
      state.room = null;
      state.myVotedSongId = null;
      updateLaunchBtnState();
      renderModal();
    });
    modalFooter.appendChild(leaveBtn);

    const rightBtns = el('div', { className: 'mp-row' });
    if (isHost) {
      const everyoneOnline = room.players.every((p) => p.connected !== false);
      const everyoneVoted = room.players.every((p) => !!p.hasVoted);
      const allOthersReady = room.players.every((p) => p.isHost || p.ready);
      const canStart = everyoneOnline && everyoneVoted && allOthersReady;
      if (!canStart) {
        const hint = !everyoneOnline
          ? 'Ada pemain offline…'
          : !everyoneVoted
            ? 'Semua pemain wajib pilih lagu'
            : 'Menunggu pemain READY…';
        rightBtns.appendChild(el('span', { className: 'mp-footer-hint' }, hint));
      }
      const startBtn = el('button', { className: 'mp-btn green', type: 'button' }, 'MULAI MATCH');
      startBtn.disabled = !canStart;
      startBtn.addEventListener('click', () => {
        unlockAudioFromGesture();
        wsSend({ type: 'start_match' });
      });
      rightBtns.appendChild(startBtn);
    } else if (me) {
      if (!me.hasVoted && !me.ready) {
        rightBtns.appendChild(el('span', { className: 'mp-footer-hint' }, 'Pilih lagu dulu untuk READY'));
      }
      const readyBtn = el('button', { className: 'mp-btn ' + (me.ready ? 'gray' : 'green'), type: 'button' }, me.ready ? 'BATAL READY' : 'SIAP (READY)');
      readyBtn.disabled = !me.ready && !me.hasVoted;
      readyBtn.addEventListener('click', () => {
        unlockAudioFromGesture();
        wsSend({ type: 'set_ready', ready: !me.ready });
      });
      rightBtns.appendChild(readyBtn);
    }
    modalFooter.appendChild(rightBtns);
  }

  function renderWaitingView() {
    modalTitle.textContent = 'MENUNGGU PEMAIN LAIN…';
    const panel = el('div', { className: 'mp-panel' });
    panel.appendChild(el('div', { className: 'mp-label' }, 'Skor Sementara (Live)'));
    const list = el('div', { className: 'mp-players' });
    state.liveRows.forEach((r) => {
      const row = el('div', { className: 'mp-podium-row' + (r.id === state.clientId ? ' me' : '') });
      row.appendChild(el('div', { className: 'mp-podium-rank' }, '#' + r.rank));
      const nm = el('div');
      nm.appendChild(el('div', null, r.name));
      nm.appendChild(el('div', { className: 'mp-podium-meta' }, r.status === 'playing' ? 'Masih bermain…' : r.status.toUpperCase()));
      row.appendChild(nm);
      row.appendChild(el('div', { className: 'mp-podium-meta' }, `${Number(r.acc || 0).toFixed(1)}%`));
      row.appendChild(el('div', { className: 'mp-podium-score' }, Number(r.score || 0).toLocaleString('en-US')));
      list.appendChild(row);
    });
    panel.appendChild(list);
    modalBody.appendChild(panel);
  }

  function renderResultsView(res) {
    const room = state.room;
    const song = findSongById(res.songId);

    modalTitle.textContent = 'HASIL MULTIPLAYER';

    const head = el('div', { className: 'mp-code-box' });
    head.appendChild(el('div', { style: 'font-weight:800;font-size:15px;' }, song ? `${song.title} — ${song.artist}` : res.songId));
    head.appendChild(el('span', { className: 'mp-pill pink' }, res.settings && res.settings.fairMode ? 'FAIR MODE' : 'CARDS MODE'));
    modalBody.appendChild(head);

    const panel = el('div', { className: 'mp-panel' });
    const medals = ['🥇', '🥈', '🥉'];
    (res.rankings || []).forEach((r, idx) => {
      const cls = 'mp-podium-row' + (idx === 0 ? ' rank-1' : '') + (r.id === state.clientId ? ' me' : '');
      const row = el('div', { className: cls });
      row.appendChild(el('div', { className: 'mp-podium-rank' }, medals[idx] || ('#' + (idx + 1))));

      const info = el('div');
      const badges = [];
      if (r.ap) badges.push('★AP');
      else if (r.fc) badges.push('FC');
      if (r.status === 'forfeited') badges.push('FORFEIT');
      else if (r.status === 'failed') badges.push('FAIL');
      info.appendChild(el('div', null, `${r.name}${badges.length ? ' · ' + badges.join(' ') : ''}`));
      const statLine = r.stats
        ? `P:${r.stats.PERFECT} G:${r.stats.GREAT} Gd:${r.stats.GOOD} B:${r.stats.BAD} M:${r.stats.MISS} · Max ${r.maxCombo}x`
        : `Max Combo ${r.maxCombo || 0}x · Miss ${r.miss || 0}`;
      info.appendChild(el('div', { className: 'mp-podium-meta' }, statLine));
      row.appendChild(info);

      const gradeBox = el('div', { style: 'text-align:right;' });
      gradeBox.appendChild(el('div', { className: 'mp-pill' }, r.grade || '-'));
      gradeBox.appendChild(el('div', { className: 'mp-podium-meta' }, `${Number(r.acc || 0).toFixed(1)}%`));
      row.appendChild(gradeBox);

      row.appendChild(el('div', { className: 'mp-podium-score' }, Number(r.score || 0).toLocaleString('en-US')));
      panel.appendChild(row);
    });
    modalBody.appendChild(panel);

    const leaveBtn = el('button', { className: 'mp-btn red sm', type: 'button' }, 'Keluar Room');
    leaveBtn.addEventListener('click', () => {
      clearRoomSession();
      wsSend({ type: 'leave_room' });
      state.room = null;
      state.myVotedSongId = null;
      state.viewingResults = null;
      updateLaunchBtnState();
      renderModal();
    });
    modalFooter.appendChild(leaveBtn);

    if (room) {
      const backBtn = el('button', { className: 'mp-btn green', type: 'button' }, 'KEMBALI KE ROOM');
      backBtn.addEventListener('click', () => {
        state.viewingResults = null;
        renderModal();
      });
      modalFooter.appendChild(backBtn);
    }
  }

  function copyText(text, btn, okLabel) {
    const prev = btn.textContent;
    const done = () => {
      btn.textContent = okLabel;
      setTimeout(() => { btn.textContent = prev; }, 1400);
    };
    const fallbackCopy = () => {
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        ta.style.cssText = 'position:fixed;top:-9999px;left:-9999px;opacity:0';
        document.body.appendChild(ta);
        ta.select();
        ta.setSelectionRange(0, text.length);
        const ok = document.execCommand && document.execCommand('copy');
        ta.remove();
        if (ok) { done(); return; }
      } catch {}
      window.prompt('Salin teks ini:', text);
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, fallbackCopy);
    } else {
      fallbackCopy();
    }
  }

  // =========================================================================
  // 7. Auto-detect ?room=XXXXX invite links OR auto-resume saved room session
  // =========================================================================
  (function bootInviteOrSession() {
    let roomCode = '';
    try {
      roomCode = new URLSearchParams(location.search).get('room') || '';
    } catch {}
    if (!roomCode) {
      try {
        if (window.parent && window.parent !== window) {
          roomCode = new URLSearchParams(window.parent.location.search).get('room') || '';
        }
      } catch {}
    }
    if (roomCode) {
      const cleanCode = roomCode.trim().toUpperCase().slice(0, 8);
      const saved = loadRoomSession();
      // If user already belongs to this exact room, resume seamlessly instead of showing empty Join form
      if (saved && saved.code === cleanCode) {
        setTimeout(() => resumeSavedSession(true), 350);
        return;
      }
      state.pendingInviteCode = cleanCode;
      setTimeout(() => {
        openModal();
        connectWs();
        renderModal();
      }, 450);
      return;
    }

    // No ?room= invite -> auto-resume saved room after reload, multitasking, or browser reopen
    const saved = loadRoomSession();
    if (saved && saved.code) {
      setTimeout(() => resumeSavedSession(false), 300);
    }
  })();
})();
