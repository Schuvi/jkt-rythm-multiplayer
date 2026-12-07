import { monitorEventLoopDelay } from 'node:perf_hooks';

function envNum(name, fallback, min, max) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

export class LoadGuard {
  constructor(opts = {}) {
    this.maxPlayers = opts.maxPlayers ?? envNum('MAX_CONCURRENT_PLAYERS', 80, 2, 1000);
    this.maxRooms = opts.maxRooms ?? envNum('MAX_ACTIVE_ROOMS', 25, 1, 300);
    this.maxMemoryMb = opts.maxMemoryMb ?? envNum('MAX_MEMORY_MB', 400, 128, 16384);
    this.lagBusyMs = opts.lagBusyMs ?? envNum('LAG_BUSY_MS', 80, 10, 2000);
    this.lagOverloadMs = opts.lagOverloadMs ?? envNum('LAG_OVERLOAD_MS', 160, 20, 5000);

    this.memRssMb = Math.round(process.memoryUsage().rss / 1048576);
    this.eventLoopLagMs = 0;

    this.histogram = monitorEventLoopDelay({ resolution: 20 });
    this.histogram.enable();

    this.sampleTimer = setInterval(() => this.sample(), 2000);
    if (this.sampleTimer.unref) this.sampleTimer.unref();
  }

  destroy() {
    clearInterval(this.sampleTimer);
    try { this.histogram.disable(); } catch {}
  }

  sample() {
    this.memRssMb = Math.round(process.memoryUsage().rss / 1048576);
    // p95 event loop delay in ms, smoothed with EMA to ignore single brief GC ticks
    const p95Ns = Number(this.histogram.percentile(95)) || 0;
    const p95Ms = Math.max(0, p95Ns / 1e6 - 20); // subtract 20ms monitor resolution floor
    this.histogram.reset();
    this.eventLoopLagMs = Math.round((this.eventLoopLagMs * 0.6 + p95Ms * 0.4) * 10) / 10;
  }

  getSnapshot(activePlayers, activeRooms) {
    const memRatio = this.memRssMb / this.maxMemoryMb;
    const lag = this.eventLoopLagMs;

    const memOverload = memRatio >= 0.85;
    const memBusy = memRatio >= 0.72;
    const lagOverload = lag >= this.lagOverloadMs;
    const lagBusy = lag >= this.lagBusyMs;

    let effectiveMaxPlayers = this.maxPlayers;
    let status = 'normal';

    if (memOverload || lagOverload) {
      // Overload: cap at current count so existing players stay undisturbed while blocking new admissions
      effectiveMaxPlayers = Math.min(this.maxPlayers, activePlayers);
      status = 'full';
    } else if (memBusy || lagBusy) {
      effectiveMaxPlayers = Math.max(2, Math.floor(this.maxPlayers * 0.7));
      status = activePlayers >= effectiveMaxPlayers ? 'full' : 'busy';
    } else if (activePlayers >= this.maxPlayers || activeRooms >= this.maxRooms) {
      status = 'full';
    } else if (activePlayers >= Math.floor(this.maxPlayers * 0.8) || activeRooms >= Math.floor(this.maxRooms * 0.85)) {
      status = 'busy';
    }

    return {
      status, // 'normal' | 'busy' | 'full'
      players: activePlayers,
      maxPlayers: this.maxPlayers,
      effectiveMaxPlayers,
      rooms: activeRooms,
      maxRooms: this.maxRooms,
      memRssMb: this.memRssMb,
      maxMemoryMb: this.maxMemoryMb,
      eventLoopLagMs: this.eventLoopLagMs,
      memOverload,
      lagOverload,
    };
  }

  getPublicStatus(activePlayers, activeRooms) {
    const s = this.getSnapshot(activePlayers, activeRooms);
    return {
      status: s.status,
      players: s.players,
      maxPlayers: s.effectiveMaxPlayers,
      rooms: s.rooms,
      maxRooms: s.maxRooms,
      lagMs: Math.round(s.eventLoopLagMs),
    };
  }

  checkCreateRoom(activePlayers, activeRooms) {
    const s = this.getSnapshot(activePlayers, activeRooms);
    if (s.memOverload || s.lagOverload) {
      return {
        allowed: false,
        code: 'SERVER_OVERLOADED',
        message: 'Server sedang sangat sibuk, tidak bisa membuat room baru saat ini. Coba beberapa saat lagi.',
      };
    }
    if (activeRooms >= s.maxRooms) {
      return {
        allowed: false,
        code: 'SERVER_ROOMS_FULL',
        message: `Jumlah room aktif sudah penuh (${activeRooms}/${s.maxRooms}). Coba gabung room yang ada atau tunggu sebentar.`,
      };
    }
    if (activePlayers >= s.effectiveMaxPlayers) {
      return {
        allowed: false,
        code: 'SERVER_FULL',
        message: `Server sedang penuh (${activePlayers}/${s.effectiveMaxPlayers} pemain). Coba beberapa saat lagi.`,
      };
    }
    if (s.status === 'busy' && activePlayers >= Math.floor(s.effectiveMaxPlayers * 0.85)) {
      return {
        allowed: false,
        code: 'SERVER_BUSY',
        message: `Server sedang sibuk (${activePlayers}/${s.effectiveMaxPlayers} pemain). Pembuatan room baru ditahan sementara.`,
      };
    }
    return { allowed: true };
  }

  checkJoinRoom(activePlayers, activeRooms) {
    const s = this.getSnapshot(activePlayers, activeRooms);
    if (s.memOverload || s.lagOverload) {
      return {
        allowed: false,
        code: 'SERVER_OVERLOADED',
        message: 'Server sedang sangat sibuk. Coba gabung lagi beberapa saat lagi.',
      };
    }
    if (activePlayers >= s.effectiveMaxPlayers) {
      return {
        allowed: false,
        code: 'SERVER_FULL',
        message: `Server sedang penuh (${activePlayers}/${s.effectiveMaxPlayers} pemain). Coba beberapa saat lagi.`,
      };
    }
    return { allowed: true };
  }

  checkSocketUpgrade(totalSockets) {
    const hardSocketCap = Math.max(this.maxPlayers * 2, 160);
    return totalSockets < hardSocketCap;
  }
}
