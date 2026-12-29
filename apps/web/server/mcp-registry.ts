import { providerIds, type ManagedMcpServer, type McpProviderBinding, type McpServerConfig, type McpServersResponse, type McpSyncStatus, type Provider, type UnmanagedMcpServer } from "../src/types.ts";
import { hashMcpConfig, maskMcpConfig, McpAdapters, mergeMaskedSecrets, normalizeMcpConfig, parseStandardMcpJson, projectConfigForProvider, validateProviderMcp } from "./mcp-adapters.ts";
import type { Store, StoredMcpBinding, StoredMcpServer } from "./store.ts";

export class McpRegistryError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(status: number, message: string, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function assertValidServerName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed || trimmed.length > 80 || /[\s/\\\0]/.test(trimmed)) {
    throw new McpRegistryError(400, "MCP server name must be 1–80 characters without spaces or slashes.");
  }
  return trimmed;
}

export class McpRegistry {
  readonly #store: Store;
  readonly #adapters: McpAdapters;

  constructor(store: Store, adapters: McpAdapters) {
    this.#store = store;
    this.#adapters = adapters;
  }

  async #readAllNative() {
    const entries = await Promise.all(providerIds.map(async (provider) => [provider, await this.#adapters.readProvider(provider)] as const));
    return Object.fromEntries(entries) as Record<Provider, Awaited<ReturnType<McpAdapters["readProvider"]>>>;
  }

  #effectiveConfig(server: StoredMcpServer, binding?: StoredMcpBinding): McpServerConfig {
    return normalizeMcpConfig(binding?.override ?? server.config);
  }

  #bindingStatus(
    provider: Provider,
    server: StoredMcpServer,
    binding: StoredMcpBinding | undefined,
    nativeConfig: McpServerConfig | undefined,
  ): { status: McpSyncStatus; unsupportedReason?: string } {
    const enabled = binding?.enabled ?? false;
    const effective = this.#effectiveConfig(server, binding);
    const unsupportedReason = validateProviderMcp(provider, server.name, effective);
    if (!enabled) {
      if (nativeConfig && binding?.lastSyncedHash) {
        const nativeHash = hashMcpConfig(provider, nativeConfig);
        if (nativeHash !== binding.lastSyncedHash) return { status: "drifted" };
        return { status: "pending" };
      }
      return { status: "disabled", ...(unsupportedReason ? { unsupportedReason } : {}) };
    }
    if (unsupportedReason) return { status: "unsupported", unsupportedReason };
    const expectedHash = hashMcpConfig(provider, effective);
    if (!nativeConfig) return { status: "pending" };
    const nativeHash = hashMcpConfig(provider, nativeConfig);
    if (nativeHash === expectedHash) return { status: "synced" };
    if (!binding?.lastSyncedHash || nativeHash !== binding.lastSyncedHash) {
      return { status: "drifted" };
    }
    return { status: "pending" };
  }

  async list(): Promise<McpServersResponse> {
    const [storedServers, storedBindings, nativeAll] = await Promise.all([
      Promise.resolve(this.#store.listMcpServers()),
      Promise.resolve(this.#store.listMcpBindings()),
      this.#readAllNative(),
    ]);
    const bindingMap = new Map<string, StoredMcpBinding>();
    for (const b of storedBindings) bindingMap.set(`${b.serverId}:${b.provider}`, b);
    const managedNames = new Set(storedServers.map((s) => s.name.toLowerCase()));
    const providerFiles = this.#adapters.providerFiles();

    const servers: ManagedMcpServer[] = storedServers.map((server) => {
      const bindings = {} as Record<Provider, McpProviderBinding>;
      for (const provider of providerIds) {
        const binding = bindingMap.get(`${server.id}:${provider}`);
        const nativeConfig = nativeAll[provider].entries.get(server.name);
        const { status, unsupportedReason } = this.#bindingStatus(provider, server, binding, nativeConfig);
        bindings[provider] = {
          provider,
          enabled: binding?.enabled ?? false,
          override: binding?.override ? maskMcpConfig(binding.override) : null,
          status,
          ...(unsupportedReason ? { unsupportedReason } : {}),
          lastSyncedAt: binding?.lastSyncedAt ?? null,
          nativePresent: !!nativeConfig,
          nativeConfig: nativeConfig ? maskMcpConfig(nativeConfig) : null,
          targetFile: providerFiles[provider],
        };
      }
      return {
        id: server.id,
        name: server.name,
        config: maskMcpConfig(server.config),
        updatedAt: server.updatedAt,
        bindings,
      };
    });

    const unmanagedMap = new Map<string, UnmanagedMcpServer>();
    const pushUnmanaged = (name: string, provider: Provider, config: McpServerConfig, readonly = false) => {
      if (managedNames.has(name.toLowerCase())) return;
      const key = name.toLowerCase();
      const group = unmanagedMap.get(key) ?? { name, providers: [] };
      group.providers.push({ provider, config: maskMcpConfig(config), targetFile: providerFiles[provider], ...(readonly ? { readonly: true } : {}) });
      unmanagedMap.set(key, group);
    };
    for (const provider of providerIds) {
      for (const [name, config] of nativeAll[provider].entries) pushUnmanaged(name, provider, config, false);
      for (const [name, config] of nativeAll[provider].readonlyEntries) pushUnmanaged(name, provider, config, true);
    }

    return {
      servers,
      unmanaged: [...unmanagedMap.values()].sort((a, b) => a.name.localeCompare(b.name)),
      providerFiles,
    };
  }

  reveal(id: string): { id: string; name: string; config: McpServerConfig; overrides: Partial<Record<Provider, McpServerConfig>> } {
    const server = this.#store.getMcpServer(id);
    if (!server) throw new McpRegistryError(404, "MCP server not found.");
    const overrides: Partial<Record<Provider, McpServerConfig>> = {};
    for (const binding of this.#store.listMcpBindings(id)) {
      if (binding.override) overrides[binding.provider] = binding.override;
    }
    return { id: server.id, name: server.name, config: server.config, overrides };
  }

  async #syncSingleBinding(
    server: StoredMcpServer,
    provider: Provider,
    binding: StoredMcpBinding,
    force: boolean,
  ): Promise<"synced" | "drifted" | "unsupported" | "disabled"> {
    const { entries } = await this.#adapters.readProvider(provider);
    const nativeConfig = entries.get(server.name);
    const effective = this.#effectiveConfig(server, binding);

    if (!binding.enabled) {
      if (!nativeConfig) {
        this.#store.saveMcpBinding({ ...binding, lastSyncedHash: null, lastSyncedAt: Date.now() });
        return "disabled";
      }
      if (!force && binding.lastSyncedHash && hashMcpConfig(provider, nativeConfig) !== binding.lastSyncedHash) {
        return "drifted";
      }
      if (binding.lastSyncedHash || force) {
        await this.#adapters.writeEntry(provider, server.name, null);
      }
      this.#store.saveMcpBinding({ ...binding, lastSyncedHash: null, lastSyncedAt: Date.now() });
      return "disabled";
    }

    const unsupported = validateProviderMcp(provider, server.name, effective);
    if (unsupported) return "unsupported";

    const expectedHash = hashMcpConfig(provider, effective);
    if (nativeConfig) {
      const nativeHash = hashMcpConfig(provider, nativeConfig);
      if (nativeHash === expectedHash) {
        this.#store.saveMcpBinding({ ...binding, lastSyncedHash: expectedHash, lastSyncedAt: Date.now() });
        return "synced";
      }
      if (!force && (!binding.lastSyncedHash || nativeHash !== binding.lastSyncedHash)) {
        return "drifted";
      }
    }

    await this.#adapters.writeEntry(provider, server.name, effective);
    this.#store.saveMcpBinding({ ...binding, lastSyncedHash: expectedHash, lastSyncedAt: Date.now() });
    return "synced";
  }

  async create(input: {
    name: string;
    config: McpServerConfig;
    enabledProviders?: Provider[];
    overrides?: Partial<Record<Provider, McpServerConfig | null>>;
    force?: boolean;
  }): Promise<{ id: string; drifted: Provider[]; unsupported: Provider[] }> {
    const name = assertValidServerName(input.name);
    if (this.#store.getMcpServerByName(name)) {
      throw new McpRegistryError(409, `An MCP server named "${name}" is already managed by Baton.`);
    }
    const server = this.#store.saveMcpServer({ name, config: normalizeMcpConfig(input.config) });
    const enabledSet = new Set(input.enabledProviders ?? []);
    const drifted: Provider[] = [];
    const unsupported: Provider[] = [];
    for (const provider of providerIds) {
      const override = input.overrides?.[provider] ? normalizeMcpConfig(input.overrides[provider]!) : null;
      const binding: StoredMcpBinding = {
        serverId: server.id,
        provider,
        enabled: enabledSet.has(provider),
        override,
        lastSyncedHash: null,
        lastSyncedAt: null,
      };
      this.#store.saveMcpBinding(binding);
      if (binding.enabled) {
        const result = await this.#syncSingleBinding(server, provider, binding, !!input.force);
        if (result === "drifted") drifted.push(provider);
        else if (result === "unsupported") unsupported.push(provider);
      }
    }
    return { id: server.id, drifted, unsupported };
  }

  async update(id: string, input: {
    name?: string;
    config?: McpServerConfig;
    force?: boolean;
  }): Promise<{ drifted: Provider[]; unsupported: Provider[] }> {
    const existing = this.#store.getMcpServer(id);
    if (!existing) throw new McpRegistryError(404, "MCP server not found.");
    const nextName = input.name !== undefined ? assertValidServerName(input.name) : existing.name;
    if (nextName.toLowerCase() !== existing.name.toLowerCase() && this.#store.getMcpServerByName(nextName)) {
      throw new McpRegistryError(409, `An MCP server named "${nextName}" already exists.`);
    }
    const nextConfig = input.config
      ? normalizeMcpConfig(mergeMaskedSecrets(input.config, existing.config))
      : existing.config;
    const oldName = existing.name;
    const updated = this.#store.saveMcpServer({ id, name: nextName, config: nextConfig });
    const bindings = this.#store.listMcpBindings(id);
    const drifted: Provider[] = [];
    const unsupported: Provider[] = [];
    for (const binding of bindings) {
      // Remove the previous key if the server was renamed and Baton previously synced it.
      if (oldName !== nextName && binding.lastSyncedHash) {
        const { entries } = await this.#adapters.readProvider(binding.provider);
        const prevNative = entries.get(oldName);
        if (prevNative && (input.force || hashMcpConfig(binding.provider, prevNative) === binding.lastSyncedHash)) {
          await this.#adapters.writeEntry(binding.provider, oldName, null);
        }
      }
      const res = await this.#syncSingleBinding(updated, binding.provider, binding, !!input.force);
      if (res === "drifted") drifted.push(binding.provider);
      else if (res === "unsupported") unsupported.push(binding.provider);
    }
    return { drifted, unsupported };
  }

  async setBinding(id: string, provider: Provider, input: {
    enabled?: boolean;
    override?: McpServerConfig | null;
    force?: boolean;
  }): Promise<{ status: "synced" | "drifted" | "unsupported" | "disabled" }> {
    const server = this.#store.getMcpServer(id);
    if (!server) throw new McpRegistryError(404, "MCP server not found.");
    const existing = this.#store.listMcpBindings(id).find((b) => b.provider === provider);
    let nextOverride: McpServerConfig | null = existing?.override ?? null;
    if (input.override !== undefined) {
      nextOverride = input.override
        ? normalizeMcpConfig(mergeMaskedSecrets(input.override, existing?.override ?? server.config))
        : null;
    }
    const nextBinding: StoredMcpBinding = {
      serverId: id,
      provider,
      enabled: input.enabled ?? existing?.enabled ?? false,
      override: nextOverride,
      lastSyncedHash: existing?.lastSyncedHash ?? null,
      lastSyncedAt: existing?.lastSyncedAt ?? null,
    };
    this.#store.saveMcpBinding(nextBinding);
    const status = await this.#syncSingleBinding(server, provider, nextBinding, !!input.force);
    return { status };
  }

  async delete(id: string, removeFromProviders = true): Promise<{ removed: Provider[]; skippedDrifted: Provider[] }> {
    const server = this.#store.getMcpServer(id);
    if (!server) throw new McpRegistryError(404, "MCP server not found.");
    const removed: Provider[] = [];
    const skippedDrifted: Provider[] = [];
    if (removeFromProviders) {
      for (const binding of this.#store.listMcpBindings(id)) {
        if (!binding.lastSyncedHash) continue;
        const { entries } = await this.#adapters.readProvider(binding.provider);
        const nativeConfig = entries.get(server.name);
        if (!nativeConfig) continue;
        if (hashMcpConfig(binding.provider, nativeConfig) === binding.lastSyncedHash) {
          await this.#adapters.writeEntry(binding.provider, server.name, null);
          removed.push(binding.provider);
        } else {
          skippedDrifted.push(binding.provider);
        }
      }
    }
    this.#store.deleteMcpServer(id);
    return { removed, skippedDrifted };
  }

  async sync(options: { serverId?: string; provider?: Provider; force?: boolean } = {}): Promise<{
    synced: number;
    drifted: number;
    unsupported: number;
  }> {
    const servers = options.serverId
      ? [this.#store.getMcpServer(options.serverId)].filter((s): s is StoredMcpServer => !!s)
      : this.#store.listMcpServers();
    if (options.serverId && !servers.length) throw new McpRegistryError(404, "MCP server not found.");
    const allBindings = this.#store.listMcpBindings(options.serverId);
    const bindingMap = new Map(allBindings.map((b) => [`${b.serverId}:${b.provider}`, b]));
    let synced = 0;
    let drifted = 0;
    let unsupported = 0;
    const targets = options.provider ? [options.provider] : [...providerIds];
    for (const server of servers) {
      for (const provider of targets) {
        const binding = bindingMap.get(`${server.id}:${provider}`);
        if (!binding) continue;
        const result = await this.#syncSingleBinding(server, provider, binding, !!options.force);
        if (result === "synced") synced++;
        else if (result === "drifted") drifted++;
        else if (result === "unsupported") unsupported++;
      }
    }
    return { synced, drifted, unsupported };
  }

  async resolveDrift(id: string, provider: Provider, resolution: "keep-central" | "adopt-native"): Promise<void> {
    const server = this.#store.getMcpServer(id);
    if (!server) throw new McpRegistryError(404, "MCP server not found.");
    const existing = this.#store.listMcpBindings(id).find((b) => b.provider === provider) ?? {
      serverId: id, provider, enabled: true, override: null, lastSyncedHash: null, lastSyncedAt: null,
    };
    if (resolution === "keep-central") {
      await this.#syncSingleBinding(server, provider, existing, true);
      return;
    }
    const { entries } = await this.#adapters.readProvider(provider);
    const nativeConfig = entries.get(server.name);
    if (!nativeConfig) {
      this.#store.saveMcpBinding({ ...existing, enabled: false, lastSyncedHash: null, lastSyncedAt: Date.now() });
      return;
    }
    const baseProjectedHash = hashMcpConfig(provider, server.config);
    const nativeHash = hashMcpConfig(provider, nativeConfig);
    const override = nativeHash === baseProjectedHash ? null : normalizeMcpConfig(nativeConfig);
    this.#store.saveMcpBinding({
      ...existing,
      enabled: true,
      override,
      lastSyncedHash: nativeHash,
      lastSyncedAt: Date.now(),
    });
  }

  async discoverAndImport(names?: string[]): Promise<{ imported: string[]; skipped: string[] }> {
    const nativeAll = await this.#readAllNative();
    const filter = names?.length ? new Set(names.map((n) => n.toLowerCase())) : null;
    const grouped = new Map<string, { name: string; entries: { provider: Provider; config: McpServerConfig }[] }>();
    for (const provider of providerIds) {
      for (const [name, config] of nativeAll[provider].entries) {
        const key = name.toLowerCase();
        if (filter && !filter.has(key)) continue;
        const group = grouped.get(key) ?? { name, entries: [] };
        group.entries.push({ provider, config });
        grouped.set(key, group);
      }
    }

    const imported: string[] = [];
    const skipped: string[] = [];
    for (const group of grouped.values()) {
      if (this.#store.getMcpServerByName(group.name)) {
        skipped.push(group.name);
        continue;
      }
      // Choose the most frequently occurring canonical config as the shared base (preferring HTTP/richer Pi config on tie).
      const counts = new Map<string, { count: number; config: McpServerConfig }>();
      for (const { config } of group.entries) {
        const key = hashMcpConfig("pi", config);
        const cur = counts.get(key);
        if (cur) cur.count++;
        else counts.set(key, { count: 1, config });
      }
      const best = [...counts.values()].sort((a, b) => b.count - a.count)[0]!.config;
      const server = this.#store.saveMcpServer({ name: group.name, config: normalizeMcpConfig(best) });
      const byProvider = new Map(group.entries.map((e) => [e.provider, e.config]));
      const now = Date.now();
      for (const provider of providerIds) {
        const nativeCfg = byProvider.get(provider);
        if (!nativeCfg) {
          this.#store.saveMcpBinding({
            serverId: server.id, provider, enabled: false, override: null, lastSyncedHash: null, lastSyncedAt: null,
          });
          continue;
        }
        const nativeHash = hashMcpConfig(provider, nativeCfg);
        const baseProjectedHash = hashMcpConfig(provider, projectConfigForProvider(provider, server.config));
        this.#store.saveMcpBinding({
          serverId: server.id,
          provider,
          enabled: true,
          override: nativeHash === baseProjectedHash ? null : normalizeMcpConfig(nativeCfg),
          lastSyncedHash: nativeHash,
          lastSyncedAt: now,
        });
      }
      imported.push(group.name);
    }
    return { imported, skipped };
  }

  async importJson(rawJson: string, enabledProviders: Provider[], force = false): Promise<{ created: string[]; updated: string[]; drifted: { name: string; provider: Provider }[] }> {
    let entries: { name: string; config: McpServerConfig }[];
    try { entries = parseStandardMcpJson(rawJson); }
    catch (error) { throw new McpRegistryError(400, error instanceof Error ? error.message : String(error)); }
    const created: string[] = [];
    const updated: string[] = [];
    const drifted: { name: string; provider: Provider }[] = [];
    for (const { name, config } of entries) {
      const existing = this.#store.getMcpServerByName(name);
      if (existing) {
        const res = await this.update(existing.id, { config, force });
        for (const provider of enabledProviders) {
          const bindRes = await this.setBinding(existing.id, provider, { enabled: true, force });
          if (bindRes.status === "drifted") drifted.push({ name, provider });
        }
        for (const p of res.drifted) {
          if (!drifted.some((d) => d.name === name && d.provider === p)) drifted.push({ name, provider: p });
        }
        updated.push(name);
      } else {
        const res = await this.create({ name, config, enabledProviders, force });
        for (const p of res.drifted) drifted.push({ name, provider: p });
        created.push(name);
      }
    }
    return { created, updated, drifted };
  }
}
