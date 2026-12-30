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
let nvidiaCheckDone = false;
let hasNvidiaSmi = false;

function formatBytesCompact(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const tb = bytes / 1024 ** 4;
  if (tb >= 1) return `${tb.toFixed(tb >= 10 ? 0 : 1)} TB`;
  const gb = bytes / 1024 ** 3;
  if (gb >= 1) return `${gb.toFixed(gb >= 100 ? 0 : 1)} GB`;
  const mb = bytes / 1024 ** 2;
  if (mb >= 1) return `${Math.round(mb)} MB`;
  return `${Math.round(bytes / 1024)} KB`;
}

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
    const load1 = loadavg()[0] ?? 0;
    return Math.min(100, Math.max(0, Math.round((load1 / Math.max(1, list.length)) * 100)));
  }
  const dTotal = total - prevCpu.total;
  const dIdle = idle - prevCpu.idle;
  prevCpu = { idle, total };
  if (dTotal <= 0) return 0;
  return Math.min(100, Math.max(0, Math.round(((dTotal - dIdle) / dTotal) * 100)));
}

async function sampleMemory(): Promise<{
  usedGb: number;
  totalGb: number;
  pct: number;
  swapUsedGb: number;
  swapTotalGb: number;
}> {
  const totalBytes = totalmem();
  let usedBytes = Math.max(0, totalBytes - freemem());
  let swapUsedGb = 0;
  let swapTotalGb = 0;

  if (process.platform === "linux" && existsSync("/proc/meminfo")) {
    try {
      const raw = readFileSync("/proc/meminfo", "utf8");
      const m = /^MemAvailable:\s+(\d+)\s+kB/m.exec(raw);
      if (m) usedBytes = Math.max(0, totalBytes - Number(m[1]) * 1024);
      const st = /^SwapTotal:\s+(\d+)\s+kB/m.exec(raw);
      const sf = /^SwapFree:\s+(\d+)\s+kB/m.exec(raw);
      if (st && sf) {
        const sTot = Number(st[1]) * 1024;
        const sFree = Number(sf[1]) * 1024;
        swapTotalGb = sTot / 1024 ** 3;
        swapUsedGb = Math.max(0, sTot - sFree) / 1024 ** 3;
      }
    } catch {
      // fallback to freemem()
    }
  } else if (process.platform === "darwin") {
    const [res, swapRes] = await Promise.all([
      safeExec("vm_stat", [], { timeoutMs: 2000 }),
      safeExec("sysctl", ["-n", "vm.swapusage"], { timeoutMs: 1500 }),
    ]);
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
    if (swapRes.ok && swapRes.stdout) {
      const totM = /total\s*=\s*([\d.]+)([MG])/i.exec(swapRes.stdout);
      const usedM = /used\s*=\s*([\d.]+)([MG])/i.exec(swapRes.stdout);
      if (totM) swapTotalGb = totM[2]!.toUpperCase() === "G" ? Number(totM[1]) : Number(totM[1]) / 1024;
      if (usedM) swapUsedGb = usedM[2]!.toUpperCase() === "G" ? Number(usedM[1]) : Number(usedM[1]) / 1024;
    }
  }

  const totalGb = totalBytes / 1024 ** 3;
  const usedGb = usedBytes / 1024 ** 3;
  const pct = totalBytes > 0 ? Math.min(100, Math.round((usedBytes / totalBytes) * 100)) : 0;
  return { usedGb, totalGb, pct, swapUsedGb, swapTotalGb };
}

function sampleLinuxCpuTemp(): number | null {
  if (process.platform !== "linux") return null;
  const base = "/sys/class/hwmon";
  if (!existsSync(base)) return null;
  const preferred = ["k10temp", "coretemp", "zenpower", "thinkpad", "dell_smm", "acpitz"];
  const found = new Map<string, number>();
  try {
    for (const entry of readdirSync(base)) {
      const namePath = `${base}/${entry}/name`;
      const tempPath = `${base}/${entry}/temp1_input`;
      if (!existsSync(namePath) || !existsSync(tempPath)) continue;
      const name = readFileSync(namePath, "utf8").trim().toLowerCase();
      const raw = Number(readFileSync(tempPath, "utf8").trim());
      if (Number.isFinite(raw) && raw > 0 && raw < 150_000) {
        found.set(name, Math.round(raw / 1000));
      }
    }
  } catch {
    return null;
  }
  for (const key of preferred) {
    if (found.has(key)) return found.get(key)!;
  }
  return null;
}

interface GpuInfo {
  pct: number;
  vramUsedGb?: number;
  vramTotalGb?: number;
  tempC?: number | null;
}

async function sampleGpu(): Promise<GpuInfo | null> {
  if (process.platform !== "linux") return null;

  // 1. NVIDIA via nvidia-smi (only if installed)
  if (!nvidiaCheckDone) {
    nvidiaCheckDone = true;
    const which = await safeExec("which", ["nvidia-smi"], { timeoutMs: 1000 });
    hasNvidiaSmi = which.ok;
  }
  if (hasNvidiaSmi) {
    const res = await safeExec(
      "nvidia-smi",
      ["--query-gpu=utilization.gpu,memory.used,memory.total,temperature.gpu", "--format=csv,noheader,nounits"],
      { timeoutMs: 1500 },
    );
    if (res.ok && res.stdout.trim()) {
      const firstLine = res.stdout.trim().split(/\r?\n/)[0] || "";
      const parts = firstLine.split(",").map((s) => Number(s.trim()));
      if (parts.length >= 4 && Number.isFinite(parts[0])) {
        return {
          pct: Math.max(0, Math.min(100, Math.round(parts[0]!))),
          vramUsedGb: Number.isFinite(parts[1]) ? parts[1]! / 1024 : undefined,
          vramTotalGb: Number.isFinite(parts[2]) ? parts[2]! / 1024 : undefined,
          tempC: Number.isFinite(parts[3]) ? Math.round(parts[3]!) : null,
        };
      }
    }
  }

  // 2. AMD DRM sysfs (<1ms, picks discrete/largest-VRAM GPU)
  const drmBase = "/sys/class/drm";
  if (!existsSync(drmBase)) return null;
  let best: (GpuInfo & { vramBytes: number }) | null = null;
  try {
    for (const card of readdirSync(drmBase)) {
      if (!/^card\d+$/.test(card)) continue;
      const devDir = `${drmBase}/${card}/device`;
      const busyPath = `${devDir}/gpu_busy_percent`;
      if (!existsSync(busyPath)) continue;
      const pct = Number(readFileSync(busyPath, "utf8").trim());
      if (!Number.isFinite(pct)) continue;

      let vramUsedBytes = 0;
      let vramTotalBytes = 0;
      const usedPath = `${devDir}/mem_info_vram_used`;
      const totalPath = `${devDir}/mem_info_vram_total`;
      if (existsSync(usedPath) && existsSync(totalPath)) {
        vramUsedBytes = Number(readFileSync(usedPath, "utf8").trim()) || 0;
        vramTotalBytes = Number(readFileSync(totalPath, "utf8").trim()) || 0;
      }

      let tempC: number | null = null;
      const hwDir = `${devDir}/hwmon`;
      if (existsSync(hwDir)) {
        for (const hw of readdirSync(hwDir)) {
          const tp = `${hwDir}/${hw}/temp1_input`;
          if (existsSync(tp)) {
            const raw = Number(readFileSync(tp, "utf8").trim());
            if (Number.isFinite(raw) && raw > 0 && raw < 150_000) {
              tempC = Math.round(raw / 1000);
              break;
            }
          }
        }
      }

      if (!best || vramTotalBytes > best.vramBytes) {
        best = {
          pct: Math.max(0, Math.min(100, Math.round(pct))),
          vramUsedGb: vramTotalBytes > 0 ? vramUsedBytes / 1024 ** 3 : undefined,
          vramTotalGb: vramTotalBytes > 0 ? vramTotalBytes / 1024 ** 3 : undefined,
          tempC,
          vramBytes: vramTotalBytes,
        };
      }
    }
  } catch {
    return null;
  }
  return best ? { pct: best.pct, vramUsedGb: best.vramUsedGb, vramTotalGb: best.vramTotalGb, tempC: best.tempC } : null;
}

interface DiskInfo {
  label: string;
  mount: string;
  usedBytes: number;
  totalBytes: number;
  pct: number;
}

async function sampleDisks(): Promise<DiskInfo[]> {
  const res = await safeExec("df", ["-kP"], { timeoutMs: 2500 });
  if (!res.ok || !res.stdout) return [];

  const seenDevices = new Set<string>();
  const disks: DiskInfo[] = [];

  for (const line of res.stdout.split(/\r?\n/).slice(1)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const m = /^(\S+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)%\s+(.+)$/.exec(trimmed);
    if (!m) continue;
    const device = m[1]!;
    const totalKb = Number(m[2]);
    const usedKb = Number(m[3]);
    const pct = Number(m[5]);
    const mount = m[6]!.trim();

    if (!device.startsWith("/dev/")) continue;
    if (totalKb < 4 * 1024 * 1024) continue; // skip tiny <4GB boot/EFI/recovery partitions

    // Normalize macOS APFS Data volume to root "/" and prefer it over the sealed read-only "/" snapshot
    const isMacData = process.platform === "darwin" && mount === "/System/Volumes/Data";
    const normMount = isMacData ? "/" : mount;

    if (
      normMount !== "/" &&
      (normMount.startsWith("/boot") ||
        normMount.startsWith("/System/") ||
        normMount.startsWith("/private/") ||
        normMount.startsWith("/Library/Developer/") ||
        normMount.startsWith("/var/") ||
        normMount.startsWith("/snap/") ||
        normMount.startsWith("/nix/") ||
        normMount.includes("/.timemachine"))
    ) {
      continue;
    }

    if (seenDevices.has(device)) continue;
    const existingIdx = disks.findIndex((d) => d.mount === normMount);
    if (existingIdx >= 0) {
      if (isMacData) {
        // Replace sealed read-only macOS "/" snapshot with the real writable APFS Data volume
        disks[existingIdx] = {
          label: "DISK /",
          mount: "/",
          usedBytes: usedKb * 1024,
          totalBytes: totalKb * 1024,
          pct: Math.max(0, Math.min(100, pct)),
        };
        seenDevices.add(device);
      }
      continue;
    }
    seenDevices.add(device);

    let label = "DISK /";
    if (normMount !== "/") {
      const base = normMount.split("/").filter(Boolean).pop() || normMount;
      label = `DISK ${base.slice(0, 10)}`;
    }

    disks.push({
      label,
      mount: normMount,
      usedBytes: usedKb * 1024,
      totalBytes: totalKb * 1024,
      pct: Math.max(0, Math.min(100, pct)),
    });
  }

  // Always place "/" first, then largest drives
  disks.sort((a, b) => {
    if (a.mount === "/" && b.mount !== "/") return -1;
    if (b.mount === "/" && a.mount !== "/") return 1;
    return b.totalBytes - a.totalBytes;
  });
  return disks.slice(0, 4);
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

interface ProcSample {
  pid: string;
  cpu: number;
  mem: number;
  rssBytes: number;
  comm: string;
}

async function sampleTopProcs(): Promise<{ byCpu: HostRow[]; byMem: HostRow[] }> {
  const args =
    process.platform === "darwin"
      ? ["-Ao", "pid,pcpu,pmem,rss,comm"]
      : ["-eo", "pid,pcpu,pmem,rss,comm"];
  const res = await safeExec("ps", args, { timeoutMs: 3000, maxBuffer: 4 * 1024 * 1024 });
  if (!res.ok) return { byCpu: [], byMem: [] };

  const procs: ProcSample[] = [];
  for (const line of res.stdout.split(/\r?\n/).slice(1)) {
    const m = /^\s*(\d+)\s+([\d.]+)\s+([\d.]+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (!m) continue;
    const pid = m[1]!;
    const cpu = Number(m[2]);
    const mem = Number(m[3]);
    const rssKb = Number(m[4]);
    const comm = m[5]!.split("/").pop() || m[5]!;
    if (comm === "ps") continue;
    procs.push({ pid, cpu, mem, rssBytes: rssKb * 1024, comm });
  }

  const byCpu: HostRow[] = [...procs]
    .sort((a, b) => b.cpu - a.cpu || b.rssBytes - a.rssBytes)
    .slice(0, 8)
    .map((p) => ({
      id: `proc-cpu:${p.pid}`,
      primary: p.comm,
      secondary: `pid ${p.pid}`,
      right: `${p.cpu.toFixed(1)}% · ${formatBytesCompact(p.rssBytes)}`,
      tone: p.cpu >= 50 ? "warn" : "normal",
    }));

  const byMem: HostRow[] = [...procs]
    .sort((a, b) => b.rssBytes - a.rssBytes || b.cpu - a.cpu)
    .slice(0, 8)
    .map((p) => ({
      id: `proc-mem:${p.pid}`,
      primary: p.comm,
      secondary: `pid ${p.pid}`,
      right: `${formatBytesCompact(p.rssBytes)} · ${p.cpu.toFixed(1)}%`,
      tone: p.mem >= 15 ? "warn" : "normal",
    }));

  return { byCpu, byMem };
}

export const deskSystemPlugin = definePlugin({
  id: "desk-system",
  name: "Host System",
  version: "0.2.0",
  description: "Cross-platform CPU, memory, swap, disks, GPU, temps, battery, and top CPU/memory processes",
  kind: "host-source",
  scope: "machine",
  pollIntervalMs: 4000,

  async collect(ctx) {
    const cpuPct = sampleCpuPct();
    const cpuTempC = sampleLinuxCpuTemp();
    const [mem, battery, procs, disks, gpu] = await Promise.all([
      sampleMemory(),
      sampleBattery(),
      sampleTopProcs(),
      sampleDisks(),
      sampleGpu(),
    ]);

    cpuHistory.push(cpuPct);
    if (cpuHistory.length > MAX_HIST) cpuHistory.shift();
    memHistory.push(mem.pct);
    if (memHistory.length > MAX_HIST) memHistory.shift();

    const coreCount = cpus().length;
    const cpuValue = `${cpuPct}%${cpuTempC !== null ? ` · ${cpuTempC}°C` : ""}`;
    const swapSuffix = mem.swapTotalGb >= 0.5 && mem.swapUsedGb >= 0.1 ? ` · SWP ${mem.swapUsedGb.toFixed(1)}G` : "";
    const memValue = `${mem.usedGb.toFixed(1)} / ${mem.totalGb.toFixed(0)} GB${swapSuffix}`;

    const meters: HostMeter[] = [
      {
        label: "CPU",
        valueText: cpuValue,
        fraction: cpuPct / 100,
        tone: cpuPct >= 85 || (cpuTempC !== null && cpuTempC >= 85) ? "danger" : cpuPct >= 65 ? "warn" : "accent",
        history: [...cpuHistory],
      },
      {
        label: "MEM",
        valueText: memValue,
        fraction: mem.pct / 100,
        tone: mem.pct >= 88 ? "danger" : mem.pct >= 75 ? "warn" : "accent",
        history: [...memHistory],
      },
    ];

    if (gpu) {
      const vramPart =
        gpu.vramTotalGb && gpu.vramTotalGb > 0
          ? ` · ${(gpu.vramUsedGb ?? 0).toFixed(1)}/${gpu.vramTotalGb.toFixed(0)}G`
          : "";
      const tempPart = gpu.tempC !== null && gpu.tempC !== undefined ? ` · ${gpu.tempC}°C` : "";
      meters.push({
        label: "GPU",
        valueText: `${gpu.pct}%${vramPart}${tempPart}`,
        fraction: gpu.pct / 100,
        tone: gpu.pct >= 90 || (gpu.tempC ?? 0) >= 85 ? "danger" : gpu.pct >= 70 ? "warn" : "accent",
      });
    }

    if (battery) {
      meters.push({
        label: battery.charging ? "BAT+" : "BAT",
        valueText: `${battery.pct}%`,
        fraction: battery.pct / 100,
        tone: battery.pct <= 15 && !battery.charging ? "danger" : battery.pct <= 30 ? "warn" : "success",
      });
    }

    for (const d of disks.slice(0, 3)) {
      meters.push({
        label: d.label,
        valueText: `${formatBytesCompact(d.usedBytes)} / ${formatBytesCompact(d.totalBytes)} (${d.pct}%)`,
        fraction: d.pct / 100,
        tone: d.pct >= 90 ? "danger" : d.pct >= 78 ? "warn" : "accent",
      });
    }

    const load1Num = Number((loadavg()[0] ?? 0).toFixed(2));
    const upSec = Math.floor(uptime());
    const up = formatDuration(upSec);
    const rootDisk = disks.find((d) => d.mount === "/") ?? disks[0];

    const sections: HostSection[] = [
      {
        id: `system:${ctx.host}`,
        pluginId: "desk-system",
        host: ctx.host,
        title: "SYSTEM",
        subtitle: `${coreCount}c · LOAD ${load1Num.toFixed(2)} · UP ${up}`,
        priority: 10,
        meters,
        rows: procs.byCpu,
      },
    ];

    if (procs.byMem.length > 0) {
      sections.push({
        id: `memory:${ctx.host}`,
        pluginId: "desk-system",
        host: ctx.host,
        title: "TOP MEMORY",
        subtitle: `${mem.usedGb.toFixed(1)} / ${mem.totalGb.toFixed(0)} GB (${mem.pct}%)`,
        priority: 12,
        rows: procs.byMem,
      });
    }

    return {
      hostSections: sections,
      machineMeta: {
        cpuPct,
        memPct: mem.pct,
        memUsedGb: Number(mem.usedGb.toFixed(1)),
        memTotalGb: Number(mem.totalGb.toFixed(0)),
        diskPct: rootDisk ? rootDisk.pct : undefined,
        diskUsedGb: rootDisk ? Number((rootDisk.usedBytes / 1024 ** 3).toFixed(0)) : undefined,
        diskTotalGb: rootDisk ? Number((rootDisk.totalBytes / 1024 ** 3).toFixed(0)) : undefined,
        cpuTempC,
        gpuPct: gpu ? gpu.pct : null,
        gpuTempC: gpu ? (gpu.tempC ?? null) : null,
        batteryPct: battery ? battery.pct : null,
        batteryCharging: battery ? battery.charging : undefined,
        load1: load1Num,
        uptimeSec: upSec,
      },
    };
  },
});
