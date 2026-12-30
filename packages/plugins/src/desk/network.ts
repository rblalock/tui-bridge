import { existsSync, readFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import {
  definePlugin,
  formatRate,
  safeExec,
  type HostRow,
  type HostSection,
} from "@tui-bridge/sdk";

let prevNet: { at: number; iface: string; rx: number; tx: number } | null = null;

function primaryIface(): { iface: string; ip: string } {
  const ifaces = networkInterfaces();
  for (const [name, addrs] of Object.entries(ifaces)) {
    if (
      !addrs ||
      name === "lo" ||
      name === "lo0" ||
      name.startsWith("tailscale") ||
      name.startsWith("utun") ||
      name.startsWith("docker") ||
      name.startsWith("br-")
    ) {
      continue;
    }
    for (const a of addrs) {
      if (a.family === "IPv4" && !a.internal) {
        return { iface: name, ip: a.address };
      }
    }
  }
  return { iface: "", ip: "" };
}

function formatFreq(raw: string): string {
  const mhz = Number(raw);
  if (!Number.isFinite(mhz) || mhz <= 0) return "";
  if (mhz >= 2400 && mhz < 2500) return "2.4 GHz";
  if (mhz >= 4900 && mhz < 5925) return "5 GHz";
  if (mhz >= 5925 && mhz < 7125) return "6 GHz";
  if (mhz >= 1000) return `${(mhz / 1000).toFixed(1)} GHz`;
  return `${Math.round(mhz)} MHz`;
}

interface WifiInfo {
  kind: "wifi" | "ethernet" | "unknown";
  ssid: string;
  signalPct: number; // -1 if unknown
  band: string;
}

async function sampleWifi(iface: string): Promise<WifiInfo> {
  if (process.platform === "linux") {
    // 1. Omarchy helper if available (gives SSID, signal %, and frequency MHz in one fast call)
    const om = await safeExec("omarchy-network-status", [], { timeoutMs: 1500 });
    if (om.ok && om.stdout.trim()) {
      const parts = om.stdout.replace(/\r/g, "").trim().split("\t");
      const kind = parts[0] === "wifi" ? "wifi" : parts[0] === "ethernet" ? "ethernet" : "unknown";
      const ssid = parts[1] || "";
      const signalPct = parts[2] && /^\d+$/.test(parts[2]) ? Number(parts[2]) : -1;
      const band = parts[3] ? formatFreq(parts[3]) : "";
      if (ssid || kind === "ethernet") {
        return { kind, ssid, signalPct, band };
      }
    }

    // 2. Fallback to `iw dev <iface> link`
    if (iface && iface.startsWith("wl")) {
      const iw = await safeExec("iw", ["dev", iface, "link"], { timeoutMs: 1500 });
      if (iw.ok) {
        const ssid = iw.stdout.match(/SSID:\s*(.+)/)?.[1]?.trim() || "";
        const freq = iw.stdout.match(/freq:\s*([\d.]+)/)?.[1] || "";
        const dbmMatch = iw.stdout.match(/signal:\s*(-?\d+)\s*dBm/);
        let signalPct = -1;
        if (dbmMatch) {
          const dbm = Number(dbmMatch[1]);
          signalPct = Math.max(0, Math.min(100, Math.round(2 * (dbm + 100))));
        }
        if (ssid) {
          return { kind: "wifi", ssid, signalPct, band: formatFreq(freq) };
        }
      }
    }
  } else if (process.platform === "darwin" && iface) {
    const mac = await safeExec("networksetup", ["-getairportnetwork", iface], { timeoutMs: 1500 });
    if (mac.ok) {
      const m = mac.stdout.match(/Current Wi-Fi Network:\s*(.+)/);
      if (m?.[1]) {
        return { kind: "wifi", ssid: m[1].trim(), signalPct: -1, band: "" };
      }
    }
  }
  return { kind: iface ? "ethernet" : "unknown", ssid: "", signalPct: -1, band: "" };
}

function sampleLinuxRates(iface: string, nowMs: number): { rxLabel: string; txLabel: string } | null {
  if (process.platform !== "linux" || !iface || !existsSync("/proc/net/dev")) return null;
  try {
    const raw = readFileSync("/proc/net/dev", "utf8");
    const line = raw.split(/\r?\n/).find((l) => l.trim().startsWith(`${iface}:`));
    if (!line) return null;
    const nums = line.split(":")[1]!.trim().split(/\s+/).map(Number);
    const rx = nums[0] ?? 0;
    const tx = nums[8] ?? 0;
    if (!prevNet || prevNet.iface !== iface || nowMs <= prevNet.at) {
      prevNet = { at: nowMs, iface, rx, tx };
      return { rxLabel: "0 B/s", txLabel: "0 B/s" };
    }
    const dt = (nowMs - prevNet.at) / 1000;
    const rxBps = Math.max(0, (rx - prevNet.rx) / dt);
    const txBps = Math.max(0, (tx - prevNet.tx) / dt);
    prevNet = { at: nowMs, iface, rx, tx };
    return { rxLabel: formatRate(rxBps), txLabel: formatRate(txBps) };
  } catch {
    return null;
  }
}

interface TailscaleInfo {
  running: boolean;
  selfName: string;
  selfIp: string;
  peers: Array<{ name: string; ip: string; os: string; online: boolean }>;
}

async function sampleTailscale(): Promise<TailscaleInfo | null> {
  const res = await safeExec("tailscale", ["status", "--json"], { timeoutMs: 3000 });
  if (!res.ok) return null;
  try {
    const d = JSON.parse(res.stdout) as {
      BackendState?: string;
      Self?: { HostName?: string; DNSName?: string; TailscaleIPs?: string[] };
      Peer?: Record<string, { HostName?: string; DNSName?: string; OS?: string; Online?: boolean; TailscaleIPs?: string[] }>;
    };
    const running = d.BackendState === "Running";
    const selfIp = (d.Self?.TailscaleIPs ?? []).find((ip) => ip.includes(".")) || "";
    const selfName = d.Self?.HostName || (d.Self?.DNSName || "").split(".")[0] || "";
    const peers: TailscaleInfo["peers"] = [];
    for (const p of Object.values(d.Peer ?? {})) {
      const name = p.HostName || (p.DNSName || "").split(".")[0] || "peer";
      const ip = (p.TailscaleIPs ?? []).find((x) => x.includes(".")) || "";
      peers.push({
        name,
        ip,
        os: p.OS || "",
        online: Boolean(p.Online),
      });
    }
    peers.sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name));
    return { running, selfName, selfIp, peers };
  } catch {
    return null;
  }
}

export const deskNetworkPlugin = definePlugin({
  id: "desk-network",
  name: "Network & Tailscale",
  version: "0.2.0",
  description: "Active Wi-Fi/LAN link, signal, throughput, and Tailscale tailnet status & peers",
  kind: "host-source",
  scope: "machine",
  pollIntervalMs: 8000,

  async collect(ctx) {
    const net = primaryIface();
    const [wifi, ts] = await Promise.all([sampleWifi(net.iface), sampleTailscale()]);
    const rates = sampleLinuxRates(net.iface, ctx.nowMs());

    const keyValues: NonNullable<HostSection["keyValues"]> = [];

    // 1. Primary network headline (e.g. "studio-wifi" or "Ethernet · eth0" or "Offline")
    const linkTitle = wifi.ssid
      ? wifi.ssid
      : net.ip
        ? `Ethernet · ${net.iface}`
        : "Offline";
    keyValues.push({
      label: "LINK",
      value: linkTitle,
      tone: net.ip ? "normal" : "danger",
      layout: "hero",
    });

    // 2. Clean subline: "80% · 6 GHz · 192.168.1.50"
    const details = [
      wifi.signalPct >= 0 ? `${wifi.signalPct}%` : "",
      wifi.band,
      net.ip || "",
    ].filter(Boolean);
    if (details.length > 0) {
      keyValues.push({
        label: "DETAIL",
        value: details.join(" · "),
        tone: "muted",
        layout: "subline",
      });
    }

    // 3. Throughput line: "↓ 21 KB/s    ↑ 6 KB/s"
    if (rates) {
      keyValues.push({
        label: "RATE",
        value: `↓ ${rates.rxLabel}    ↑ ${rates.txLabel}`,
        tone: "accent",
        layout: "subline",
      });
    }

    const meters: NonNullable<HostSection["meters"]> = [];
    if (wifi.kind === "wifi" && wifi.signalPct >= 0) {
      meters.push({
        label: "SIGNAL",
        valueText: `${wifi.signalPct}%${wifi.band ? ` · ${wifi.band}` : ""}`,
        fraction: wifi.signalPct / 100,
        tone: wifi.signalPct <= 35 ? "danger" : wifi.signalPct <= 60 ? "warn" : "success",
      });
    }

    // 4. Compact single-line Tailscale status (avoid duplicating full peer table per host)
    const onlinePeers = (ts?.peers ?? []).filter((p) => p.online).length;
    if (ts) {
      keyValues.push({
        label: "TAILSCALE",
        value: ts.running
          ? `${ts.selfIp || "UP"} · ${onlinePeers} peers`
          : "DOWN",
        tone: ts.running ? "success" : "warn",
        layout: "row",
      });
    }

    const compactLink =
      wifi.kind === "wifi"
        ? wifi.signalPct >= 0
          ? `Wi-Fi ${wifi.signalPct}%`
          : wifi.ssid
            ? `Wi-Fi · ${wifi.ssid}`
            : "Wi-Fi"
        : net.ip
          ? "LAN"
          : "Offline";

    const section: HostSection = {
      id: `network:${ctx.host}`,
      pluginId: "desk-network",
      host: ctx.host,
      title: "NETWORK",
      subtitle: wifi.kind === "wifi" && wifi.signalPct >= 0 ? `${wifi.signalPct}%` : net.iface || undefined,
      priority: 25,
      meters: meters.length > 0 ? meters : undefined,
      keyValues,
    };

    return {
      hostSections: [section],
      machineMeta: {
        netLink: compactLink,
        netSignalPct: wifi.signalPct >= 0 ? wifi.signalPct : null,
        netRateLabel: rates ? `↓${rates.rxLabel} ↑${rates.txLabel}` : undefined,
        ...(ts?.running ? { tailscaleIp: ts.selfIp, tailscaleName: ts.selfName } : {}),
      },
    };
  },
});
