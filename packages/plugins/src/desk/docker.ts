import { definePlugin, safeExec, type HostRow, type HostSection } from "@tui-bridge/sdk";

export const deskDockerPlugin = definePlugin({
  id: "desk-docker",
  name: "Docker Containers",
  version: "0.1.0",
  description: "Running Docker containers first, with exited containers cleanly collapsed",
  kind: "host-source",
  scope: "machine",
  pollIntervalMs: 12_000,

  async detect() {
    const res = await safeExec("which", ["docker"], { timeoutMs: 1500 });
    return res.ok;
  },

  async collect(ctx) {
    const res = await safeExec(
      "docker",
      ["ps", "-a", "--format", "{{.ID}}\t{{.Names}}\t{{.Image}}\t{{.State}}\t{{.Status}}"],
      { timeoutMs: 5000, maxBuffer: 16 * 1024 * 1024 },
    );
    if (!res.ok) {
      return {
        hostSections: [
          {
            id: `docker:${ctx.host}`,
            pluginId: "desk-docker",
            host: ctx.host,
            title: "DOCKER",
            priority: 30,
            error: "Docker daemon unavailable",
          },
        ],
      };
    }

    const running: HostRow[] = [];
    let exitedCount = 0;

    for (const line of res.stdout.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const [id, name, image, state, status] = line.split("\t");
      if (!id || !name) continue;
      const isLive = (state || "").toLowerCase() === "running";
      if (isLive) {
        running.push({
          id: `docker:${id}`,
          primary: name,
          secondary: `${image || ""} · ${status || "running"}`,
          right: "RUN",
          tone: "success",
        });
      } else {
        exitedCount++;
      }
    }

    const section: HostSection = {
      id: `docker:${ctx.host}`,
      pluginId: "desk-docker",
      host: ctx.host,
      title: "DOCKER",
      subtitle: `${running.length} running · ${exitedCount} exited`,
      priority: 30,
      rows: running.slice(0, 12),
      hiddenRowCount: exitedCount > 0 ? exitedCount : undefined,
      hiddenRowLabel: exitedCount > 0 ? `${exitedCount} exited containers hidden` : undefined,
    };

    return { hostSections: [section] };
  },

  actions: {
    read_logs: {
      id: "read_logs",
      description: "Read recent Docker logs for a container on this host",
      mutating: false,
      inputSchema: {
        type: "object",
        properties: {
          container: { type: "string" },
          tail: { type: "number" },
        },
        required: ["container"],
      },
      async run(ctx, args) {
        const container = String(args["container"] || "").trim();
        const tail = Math.min(200, Math.max(5, Number(args["tail"] || 50)));
        if (!container || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(container)) {
          return { ok: false, message: "Invalid container name or id." };
        }
        const res = await safeExec("docker", ["logs", "--tail", String(tail), "--timestamps", container], {
          timeoutMs: 5000,
          maxBuffer: 2 * 1024 * 1024,
        });
        if (!res.ok) {
          return { ok: false, message: res.stderr.trim() || `docker logs failed for ${container}` };
        }
        const combined = [res.stdout, res.stderr].filter(Boolean).join("\n").slice(-8000);
        return {
          ok: true,
          message: `Read ${tail} log lines from ${container}`,
          data: { host: ctx.host, container, tail, logs: combined },
        };
      },
    },
  },
});
