import type { PluginManifest } from "@tui-bridge/sdk";
import { capyPlugin } from "./agents/capy.ts";
import { cursorCloudPlugin } from "./agents/cursor-cloud.ts";
import { devinPlugin } from "./agents/devin.ts";
import { herdrPlugin } from "./agents/herdr.ts";
import { rexPlugin } from "./agents/rex.ts";
import { localSessionsPlugin } from "./agents/sessions.ts";
import { t3Plugin } from "./agents/t3.ts";
import { posthogPlugin } from "./custom/posthog.ts";
import { vercelPlugin } from "./custom/vercel.ts";
import { weatherPlugin } from "./custom/weather.ts";
import { xorPlugin } from "./custom/xor.ts";
import { deskDockerPlugin } from "./desk/docker.ts";
import { deskHerdrPlugin } from "./desk/herdr.ts";
import { deskNetworkPlugin } from "./desk/network.ts";
import { deskRexPlugin } from "./desk/rex.ts";
import { deskSystemPlugin } from "./desk/system.ts";
import { usageAggregatorPlugin } from "./usage/aggregator.ts";
import { calendarPlugin } from "./work/calendar.ts";
import { githubPlugin } from "./work/github.ts";
import { linearPlugin } from "./work/linear.ts";
import { todoistPlugin } from "./work/todoist.ts";

export {
  herdrPlugin,
  rexPlugin,
  t3Plugin,
  capyPlugin,
  devinPlugin,
  cursorCloudPlugin,
  localSessionsPlugin,
  calendarPlugin,
  todoistPlugin,
  githubPlugin,
  linearPlugin,
  usageAggregatorPlugin,
  deskSystemPlugin,
  deskNetworkPlugin,
  deskRexPlugin,
  deskHerdrPlugin,
  deskDockerPlugin,
  weatherPlugin,
  xorPlugin,
  vercelPlugin,
  posthogPlugin,
};

export function builtinPlugins(): PluginManifest[] {
  return [
    herdrPlugin,
    rexPlugin,
    t3Plugin,
    capyPlugin,
    devinPlugin,
    cursorCloudPlugin,
    localSessionsPlugin,
    calendarPlugin,
    todoistPlugin,
    githubPlugin,
    linearPlugin,
    usageAggregatorPlugin,
    deskSystemPlugin,
    deskNetworkPlugin,
    deskRexPlugin,
    deskHerdrPlugin,
    deskDockerPlugin,
    weatherPlugin,
    xorPlugin,
    vercelPlugin,
    posthogPlugin,
  ];
}
