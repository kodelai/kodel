/**
 * The settings service of a node (TASK-9W9E, `docs/settings.md`): the stores of `@kodel-ai/local` and the two the
 * CLI keeps, the voice (through the node's `NodeVoice`, which caches what it read and checks a key with its
 * provider) and the MCP access (its switch). The node's own process writes through it; a manager's process reads
 * and proposes, and has no `NodeVoice`: a write of the voice there is refused.
 */
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type CredentialStore,
  createSettingsService,
  NodeSecrets,
  nodeProjectFolder,
  ProjectSecrets,
  readRegistry,
  type SettingsService,
  sameSettingValue,
  settingAt,
  settingsChanged,
  type ValueStore,
  VoiceSecrets,
} from "@kodel-ai/local";
import {
  availableModesOf,
  decodeVoiceSettings,
  KodelError,
  SANDBOX_MODES,
  type VoiceSettings,
} from "@kodel-ai/pipeline-core";
import { sandboxOf } from "@kodel-ai/pipeline-core/node";
import type { TelemetryService } from "./telemetry/service";
import { readTelemetryState } from "./telemetry/state-file";
import type { NodeVoice } from "./voice/node-voice";
import { VOICE_PROVIDERS, voiceKeyName } from "./voice/providers";
import { McpSwitch } from "./web/mcp-access";

export interface NodeSettingsOptions {
  base: string;
  /** The node's voice; only the node's process has it, and only it writes the voice. */
  voice?: NodeVoice;
  /** The `--mcp` flag the node was started with: MCP access when the person never switched it. */
  mcpFlag?: boolean;
  /** The usage data of the node; absent in a process that only reads and proposes. */
  telemetry?: Pick<TelemetryService, "status" | "decide">;
  /** After a credential changed: the node's redaction takes the new value. */
  secretsChanged?: () => Promise<void>;
  /** Whether Docker answers (a test gives its own). */
  docker?: () => Promise<boolean>;
  /** The node's sign-in to GitHub, for the hint of the lines that need it. */
  github?: () => Promise<{ available: boolean; connected: boolean; login?: string }>;
}

const voiceFile = (base: string) => join(base, "voice", "settings.json");

async function readVoice(base: string): Promise<VoiceSettings> {
  try {
    return decodeVoiceSettings(JSON.parse(await readFile(voiceFile(base), "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { providers: {} };
    throw error;
  }
}

const refusal = (result: { ok: false; code: string; message: string }) =>
  new KodelError("SETTINGS_INVALID", result.message, undefined, { reason: result.code });

/** The node's voice: read from its file, written through `NodeVoice`, one provider's values at a time. */
function voiceStore(options: NodeSettingsOptions): ValueStore {
  return {
    async read(_ctx, paths) {
      const settings = await readVoice(options.base);
      return paths.map((path) => settingAt(settings, path));
    },
    async write(_ctx, changes, credentials = []) {
      const voice = options.voice;
      if (voice === undefined)
        throw new KodelError("SETTINGS_INVALID", "only the node writes its voice");
      const settings = await readVoice(options.base);
      const changed = changes
        .map((c) => ({ setting: c.setting, from: c.from, now: settingAt(settings, c.path) }))
        .filter((c) => !sameSettingValue(c.from, c.now));
      if (changed.length > 0) throw settingsChanged(changed);
      const patches = new Map<string, Record<string, unknown>>();
      let defaultTo: { to: string | undefined } | undefined;
      for (const change of changes) {
        if (change.path[0] === "default") {
          defaultTo = { to: change.to as string | undefined };
          continue;
        }
        const provider = change.path[1] as string;
        const key = change.path[2] as string;
        patches.set(provider, { ...(patches.get(provider) ?? {}), [key]: change.to ?? null });
      }
      // A key goes in the same save as its provider's values: a new provider is made with them, its key checked first.
      for (const credential of credentials) {
        if (credential.action === "remove") {
          throw new KodelError(
            "SETTINGS_INVALID",
            "a voice provider's key is taken away with the provider, in Voice of the node's settings",
          );
        }
        patches.set(credential.name, {
          ...(patches.get(credential.name) ?? {}),
          key: credential.value ?? "",
        });
      }
      // One save a provider: when one fails after another was saved, the change is said to be partly written.
      let saved = 0;
      const partly = (result: { ok: false; code: string; message: string }) =>
        saved === 0
          ? refusal(result)
          : new KodelError(
              "SETTINGS_WRITE_FAILED",
              `${result.message}; what was saved of the voice before it stays: see Voice in the node's settings`,
              undefined,
              { reason: result.code },
            );
      for (const [provider, patch] of patches) {
        const by = credentials.find((c) => c.name === provider)?.by ?? "settings";
        const result = await voice.save(provider, patch, by);
        if (!result.ok) throw partly(result);
        saved++;
      }
      if (defaultTo !== undefined) {
        const result = await voice.setDefault(defaultTo.to ?? null);
        if (!result.ok) throw partly(result);
      }
    },
  };
}

/** The keys of the voice providers: a key is checked with its provider when it is stored, and it makes the provider. */
function voiceKeys(options: NodeSettingsOptions): CredentialStore {
  return {
    via: "voice",
    async stored(_ctx, names) {
      const status = await new VoiceSecrets(options.base).status(names.map(voiceKeyName));
      return names.map((name) => status[voiceKeyName(name)] === true);
    },
    async store(_ctx, change) {
      const voice = options.voice;
      if (voice === undefined)
        throw new KodelError("SETTINGS_INVALID", "only the node writes its voice");
      if (change.action === "remove") {
        throw new KodelError(
          "SETTINGS_INVALID",
          "a voice provider's key is taken away with the provider, in Voice of the node's settings",
        );
      }
      const result = await voice.save(change.name, { key: change.value ?? "" }, change.by);
      if (!result.ok) throw refusal(result);
    },
    problem: (_name, value) => (value.trim() === "" ? "paste the key" : undefined),
  };
}

/** The MCP access of the node: its switch, and the flag the node was started with when it was never switched. */
function mcpStore(options: NodeSettingsOptions): ValueStore {
  const file = join(options.base, "web", "mcp.json");
  const readSwitch = async (): Promise<boolean | undefined> => {
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch {
      return undefined;
    }
    try {
      const data = JSON.parse(text) as { v?: unknown; enabled?: unknown };
      return data.v === 1 && typeof data.enabled === "boolean" ? data.enabled : false;
    } catch {
      return false;
    }
  };
  return {
    async read(_ctx, paths) {
      const enabled = await readSwitch();
      return paths.map(() => enabled);
    },
    async fallback() {
      return options.mcpFlag === undefined ? undefined : { value: options.mcpFlag, source: "flag" };
    },
    async write(_ctx, changes) {
      const now = await readSwitch();
      const changed = changes
        .filter((c) => !sameSettingValue(c.from, now))
        .map((c) => ({ setting: c.setting, from: c.from, now }));
      if (changed.length > 0) throw settingsChanged(changed);
      const last = changes.at(-1);
      await new McpSwitch(join(options.base, "web"), options.mcpFlag ?? false).set(
        last?.to === true,
      );
    },
  };
}

/** The person's answer about usage data (`docs/telemetry.md`); nothing is kept before they gave one. */
function telemetryStore(options: NodeSettingsOptions): ValueStore {
  const read = async (): Promise<boolean | undefined> => {
    const { consent } =
      (await options.telemetry?.status()) ?? (await readTelemetryState(options.base));
    return consent === "on" ? true : consent === "off" ? false : undefined;
  };
  return {
    async read(_ctx, paths) {
      const now = await read();
      return paths.map(() => now);
    },
    async write(ctx, changes) {
      const { telemetry } = options;
      if (telemetry === undefined)
        throw new KodelError("SETTINGS_INVALID", "only the node writes this setting");
      const now = await read();
      const changed = changes
        .filter((c) => !sameSettingValue(c.from, now))
        .map((c) => ({ setting: c.setting, from: c.from, now }));
      if (changed.length > 0) throw settingsChanged(changed);
      await telemetry.decide(changes.at(-1)?.to === true, ctx.by ?? "settings");
    },
  };
}

const dockerAnswers = () =>
  new Promise<boolean>((resolve) => {
    execFile("docker", ["info", "--format", "{{.ServerVersion}}"], { timeout: 3_000 }, (error) =>
      resolve(error === null),
    );
  });

export function nodeSettingsService(options: NodeSettingsOptions): SettingsService {
  const base = options.base;
  // Asked of Docker once in a while, not for every line of every proposal shown.
  let docker: { at: number; ok: Promise<boolean> } | undefined;
  const dockerNow = () => {
    if (docker === undefined || Date.now() - docker.at > 15_000) {
      docker = { at: Date.now(), ok: (options.docker ?? dockerAnswers)() };
    }
    return docker.ok;
  };
  return createSettingsService({
    base,
    async project(id) {
      const entry = (await readRegistry(base)).projects.find((p) => p.id === id);
      if (entry === undefined) return undefined;
      const folder = nodeProjectFolder(base, id);
      return { id, home: { root: entry.path, folder, file: join(folder, "settings.yaml") } };
    },
    values: {
      voice: voiceStore(options),
      "mcp-access": mcpStore(options),
      telemetry: telemetryStore(options),
    },
    credentials: { "voice-keys": voiceKeys(options) },
    async params(param, ctx) {
      if (param === "provider") {
        const known = VOICE_PROVIDERS.filter((p) => p.available).map((p) => p.id);
        const set = Object.keys((await readVoice(base)).providers);
        return { valid: known, listed: set };
      }
      if (param === "secret" && ctx.project !== undefined) {
        const key = join("projects", ctx.project.id).split("\\").join("/");
        const names = (await new ProjectSecrets(base, key).list()).map((s) => s.name);
        return { valid: "any", listed: names };
      }
      if (param === "secret") {
        const names = (await new NodeSecrets(base).list()).map((s) => s.name);
        return { valid: "any", listed: names };
      }
      return undefined;
    },
    async hint(check) {
      if (check === "github_ready") {
        const account = await options.github?.().catch(() => undefined);
        if (account === undefined) return undefined;
        if (account.connected) {
          return {
            ok: true,
            text: `The node is signed in to GitHub${account.login === undefined ? "" : ` as ${account.login}`}.`,
          };
        }
        return {
          ok: false,
          text: account.available
            ? "The node is not signed in to GitHub: sign it in before its issues can be read."
            : "This node cannot sign in to GitHub: it knows no GitHub app to sign in with.",
        };
      }
      if (check !== "docker_ready") return undefined;
      const ok = await dockerNow();
      return ok
        ? { ok: true, text: "Docker is running on this machine." }
        : {
            ok: false,
            text: "Docker does not answer on this machine: start it before you choose it.",
          };
    },
    async unavailable(id) {
      if (id !== "node.sandbox.mode") return undefined;
      const sandbox = sandboxOf(await readRegistry(base));
      const allowed = availableModesOf(sandbox);
      const values = SANDBOX_MODES.filter((m) => !allowed.includes(m));
      return {
        values,
        why: "not among the modes this node allows: add it to executor.sandbox.available in the registry on the node's machine",
      };
    },
    async changed(stores) {
      // A task source added or taken away changes which plugins run, and so which variables are withheld.
      const redacted = ["project-secrets", "node-secrets", "voice-keys", "task-sources"];
      if (stores.some((s) => redacted.includes(s))) {
        await options.secretsChanged?.();
      }
    },
  });
}
