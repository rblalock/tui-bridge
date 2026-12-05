import { existsSync, readdirSync, readFileSync } from "node:fs";
import { cpus, freemem, loadavg, totalmem, uptime } from "node:os";
import {
  definePlugin,
  formatDuration,
  safeExec,
  type HostMeter,
  type HostRow,
  type HostSection,
} from "@tui-bridge/sdk";

let prevCpu: { idle: number; total: number } | null = null;
const cpuHistory: number[] = [];
const memHistory: number[] = [];
const MAX_HIST = 32;

function sampleCpuPct(): number {
  const list = cpus();
  let idle = 0;
  let total = 0;
  for (const c of list) {
    idle += c.times.idle;
    total += c.times.user + c.times.nice + c.times.sys + c.times.irq + c.times.idle;
  }
  if (!prevCpu) {
    prevCpu = { idle, total };
    // Estimate from 1m load average on very first sample
    const load1 = loadavg()[0] ?? 0;
    return Math.min(100, Math.max(0, Math.round((load1 / Math.max(1, list.length)) * 100)));
  }
  const dTotal = total - prevCpu.total;
  const dIdle = idle - prevCpu.idle;
  prevCpu = { idle, total };
  if (dTotal <= 0) return 0;
  return Math.min(100, Math.max(0, Math.round(((dTotal - dIdle) / dTotal) * 100)));
}

async function sampleMemory(): Promise<{ usedGb: number; totalGb: number; pct: number }> {
  const totalBytes = totalmem();
  let usedBytes = Math.max(0, totalBytes - freemem());

  // On Linux, MemAvailable from /proc/meminfo is far more accurate than os.freemem()
  if (process.platform === "linux" && existsSync("/proc/meminfo")) {
    try {
      const raw = readFileSync("/proc/meminfo", "utf8");
      const m = /^MemAvailable:\s+(\d+)\s+kB/m.exec(raw);
      if (m) usedBytes = Math.max(0, totalBytes - Number(m[1]) * 1024);
    } catch {
      // fallback to freemem()
    }
  } else if (process.platform === "darwin") {
    // On macOS, os.freemem() only counts completely untouched pages (~1-2% on healthy Macs).
    // Match Activity Monitor "Memory Used": (Anonymous - Purgeable) + Wired + Compressed.
    const res = await safeExec("vm_stat", [], { timeoutMs: 2000 });
    if (res.ok && res.stdout) {
      const pageSizeMatch = /page size of (\d+) bytes/i.exec(res.stdout);
      const pageSize = pageSizeMatch ? Number(pageSizeMatch[1]) : 16384;
      const pages = (label: string): number => {
        const m = new RegExp(`^${label}:\\s+(\\d+)`, "m").exec(res.stdout);
        return m ? Number(m[1]) : 0;
      };
      const wired = pages("Pages wired down");
      const compressed = pages("Pages occupied by compressor");
      const anonymous = pages("Anonymous pages");
      const purgeable = pages("Pages purgeable");
      const active = pages("Pages active");
      const appPages = anonymous > 0 ? Math.max(0, anonymous - purgeable) : active;
      const computed = (appPages + wired + compressed) * pageSize;
      if (computed > 0 && computed <= totalBytes) {
        usedBytes = computed;
      }
    }
  }

  const totalGb = totalBytes / (1024 ** 3);
  const usedGb = usedBytes / (1024 ** 3);
  const pct = totalBytes > 0 ? Math.min(100, Math.round((usedBytes / totalBytes) * 100)) : 0;
  return { usedGb, totalGb, pct };
}

async function sampleBattery(): Promise<{ pct: number; charging: boolean } | null> {
  if (process.platform === "linux") {
    const base = "/sys/class/power_supply";
    if (!existsSync(base)) return null;
    try {
      for (const entry of readdirSync(base)) {
        if (!entry.startsWith("BAT")) continue;
        const cap = Number(readFileSync(`${base}/${entry}/capacity`, "utf8").trim());
        const status = readFileSync(`${base}/${entry}/status`, "utf8").trim().toLowerCase();
        if (Number.isFinite(cap)) {
          return { pct: cap, charging: status === "charging" || status === "full" };
        }
      }
    } catch {
      return null;
    }
    return null;
  }
  if (process.platform === "darwin") {
    const res = await safeExec("pmset", ["-g", "batt"], { timeoutMs: 2000 });
    if (!res.ok) return null;
    const m = /(\d+)%;\s*([^;]+)/.exec(res.stdout);
    if (!m) return null;
    return {
      pct: Number(m[1]),
      charging: m[2]!.toLowerCase().includes("charging") || m[2]!.toLowerCase().includes("charged"),
    };
  }
  return null;
}

async function sampleTopProcs(): Promise<HostRow[]> {
  const args =
    process.platform === "darwin"
      ? ["-Ao", "pid,pcpu,pmem,comm", "-r"]
      : ["-eo", "pid,pcpu,pmem,comm", "--sort=-pcpu"];
  const res = await safeExec("ps", args, { timeoutMs: 3000 });
  if (!res.ok) return [];

  const rows: HostRow[] = [];
  const lines = res.stdout.split(/\r?\n/).slice(1);
  for (const line of lines) {
    const m = /^\s*(\d+)\s+([\d.]+)\s+([\d.]+)\s+(.+?)\s*$/.exec(line);
    if (!m) continue;
    const pid = m[1]!;
    const cpu = Number(m[2]);
    const mem = Number(m[3]);
    const comm = m[4]!.split("/").pop() || m[4]!;
    if (comm === "ps") continue;
    rows.push({
      id: `proc:${pid}`,
      primary: comm,
      secondary: `pid ${pid}`,
      right: `${cpu.toFixed(1)}% · ${mem.toFixed(1)}%`,
      tone: cpu >= 50 ? "warn" : "normal",
    });
    if (rows.length >= 8) break;
  }
  return rows;
}

export const deskSystemPlugin = definePlugin({
  id: "desk-system",
  name: "Host System",
  version: "0.1.0",
  description: "Cross-platform CPU, memory, battery, load, uptime, and top processes",
  kind: "host-source",
  scope: "machine",
  pollIntervalMs: 4000,

  async collect(ctx) {
    const cpuPct = sampleCpuPct();
    const [mem, battery, procs] = await Promise.all([sampleMemory(), sampleBattery(), sampleTopProcs()]);

    cpuHistory.push(cpuPct);
    if (cpuHistory.length > MAX_HIST) cpuHistory.shift();
    memHistory.push(mem.pct);
    if (memHistory.length > MAX_HIST) memHistory.shift();

    const meters: HostMeter[] = [
      {
        label: "CPU",
        valueText: `${cpuPct}%`,
        fraction: cpuPct / 100,
        tone: cpuPct >= 85 ? "danger" : cpuPct >= 65 ? "warn" : "accent",
        history: [...cpuHistory],
      },
      {
        label: "MEM",
        valueText: `${mem.usedGb.toFixed(1)} / ${mem.totalGb.toFixed(0)} GB`,
        fraction: mem.pct / 100,
        tone: mem.pct >= 88 ? "danger" : mem.pct >= 75 ? "warn" : "accent",
        history: [...memHistory],
      },
    ];

    if (battery) {
      meters.push({
        label: battery.charging ? "BAT+" : "BAT",
        valueText: `${battery.pct}%`,
        fraction: battery.pct / 100,
        tone: battery.pct <= 15 && !battery.charging ? "danger" : battery.pct <= 30 ? "warn" : "success",
      });
    }

    const load1 = (loadavg()[0] ?? 0).toFixed(2);
    const up = formatDuration(uptime());

    const section: HostSection = {
      id: `system:${ctx.host}`,
      pluginId: "desk-system",
      host: ctx.host,
      title: "SYSTEM",
      subtitle: `LOAD ${load1} · UP ${up}`,
      priority: 10,
      meters,
      rows: procs,
    };

    return {
      hostSections: [section],
      machineMeta: {
        cpuPct,
        memPct: mem.pct,
        batteryPct: battery ? battery.pct : null,
      },
    };
  },
});
