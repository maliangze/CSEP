import { Type } from 'typebox';
import { validOutputName } from '../../common/conversation-output-name';
import { z } from 'zod';
import { createRequire } from 'node:module';
import { createHash, randomUUID } from 'node:crypto';
import { link, mkdir, realpath, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { managedFileWriteAccess } from '../../../pi-extension/guard';
import { resolveWorkspaceResult } from '../../data/workspace-result-path';
import { isSafeDeliveryPath } from '../../domain/arrangement-plan';
import { ToolSchema, type Tool } from '@modelcontextprotocol/sdk/types.js';
import { connectorCommandMinArgs, ConnectorInputError, SCHEDULED_CONNECTOR_PREPARE_MS, ScheduledConnectorError } from '../../domain/connectors';
import { waitWithSignal } from '../../common/with-timeout';
import type { ConnectorBinding, ConnectorCommandBinding, ConnectorCommandResult, ConnectorFileReader, ConnectorWorkspaceOutput, ScheduledToolExecution } from '../../domain/connectors';
import type { PiAgentSessionConfig } from './pi-agent-runtime';
import { createMcpRuntime, type McpRuntime, type McpToolResult } from './pi-mcp-client';
import { scheduledConnectorCatalogSchema, type ScheduledConnectorCatalog, type ScheduledConnectorTool } from '../../../src/shared/scheduled-tasks';
import type { ConnectorId } from '../../../src/shared/connectors';
import { mcpToolName, scheduledMcpServerName } from '../../common/mcp-tool-name';
const Ajv = createRequire(import.meta.url)('ajv') as typeof import('ajv');
const executeInput = (id: ConnectorId) => z.object({ args: z.array(z.string().max(64000)).min(connectorCommandMinArgs(id)).max(128) }).strict();
const pathInput = z.object({ path: z.string().min(1).max(256) }).strict();
const remoteInput = z.object({ tool: z.string().min(1).max(120), args: z.record(z.string(), z.unknown()) }).strict();
const toolPrefix = (id: string): string => id.replaceAll('-', '_');
function queryAction(provider: ConnectorCommandBinding, args: string[]): string | undefined {
    const known = provider.scheduledOperation?.(args)?.dingTalkAction;
    if (known || provider.id === 'dingtalk') return known;
    const end = args.findIndex(arg => arg.startsWith('-'));
    return args.slice(0, end < 0 ? 2 : Math.min(end, 2)).join(' ') || undefined;
}
export function connectorWorkspaceOutput(config: Pick<PiAgentSessionConfig,
  'workspaceDir' | 'toolPolicy' | 'registerWrittenFile' | 'scheduledTools' | 'assertToolCurrent' | 'scheduledConnectorDeliverables' | 'scheduledBrowserPaths'>,
  browser = false): ConnectorWorkspaceOutput | undefined {
  const policy = config.toolPolicy
  const output = policy?.conversationOutput
  const register = config.registerWrittenFile
  if (!policy?.fileAccess || policy.workspaceDir !== config.workspaceDir || policy.preset === 'read-only' || !policy.allowedTools.includes('write')) return
  const conversation = register && !policy.unattended && !config.scheduledTools && output && output.status !== 'unsafe' ? output : undefined
  const planned = new Map(!browser && policy.unattended && config.scheduledTools ? (config.scheduledConnectorDeliverables ?? []).map(item => [item.id, item.path]) : [])
  const paths = browser && policy.unattended && config.scheduledTools ? (config.scheduledBrowserPaths ?? [])
    .filter(path => isSafeDeliveryPath(path) && validOutputName(basename(path), 'browser')) : []
  if (!conversation && !planned.size && !paths.length) return
  const save = async (relativePath: string, bytes: Uint8Array, signal: AbortSignal, registerResult: boolean) => {
      const path = managedFileWriteAccess(relativePath, policy)?.path
      if (!path) throw new Error('Result path denied')
      const parent = dirname(path)
      signal.throwIfAborted()
      config.assertToolCurrent?.()
      await mkdir(parent, { recursive: true })
      if (managedFileWriteAccess(relativePath, policy)?.path !== path) throw new Error('Result directory changed')
      if (await realpath(parent) !== parent) throw new Error('Result directory changed')
      const temporary = join(parent, '.' + randomUUID() + '.tmp')
      signal.throwIfAborted()
      config.assertToolCurrent?.()
      await writeFile(temporary, bytes, { flag: 'wx', mode: 0o600, signal }).catch(async error => {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') await unlink(temporary).catch(() => undefined)
        throw error
      })
      try {
        if (managedFileWriteAccess(relativePath, policy)?.path !== path || await realpath(parent) !== parent) {
          throw new Error('Result directory changed')
        }
        signal.throwIfAborted()
        config.assertToolCurrent?.()
        await link(temporary, path)
      } finally { await unlink(temporary).catch(() => undefined) }
      try {
        signal.throwIfAborted()
        config.assertToolCurrent?.()
        const file = await resolveWorkspaceResult(config.workspaceDir, relativePath)
        if (file.path !== path || file.stat.size !== bytes.byteLength || file.stat.nlink !== 1) throw new Error('Result file changed')
        if (registerResult) await register?.(path)
        return { path: relativePath, registered: true }
      } catch { return { path: relativePath, registered: false } }
  }
  return {
    ...(paths.length ? { plannedFilenames: paths.map(path => basename(path)) } : {}),
    async publish(filename, bytes, signal) {
      if (paths.length) {
        const matches = paths.filter(path => basename(path) === filename)
        if (matches.length !== 1) throw new ConnectorInputError('请指定本次任务中唯一的计划文件名。')
        return save(matches[0], bytes, signal, false)
      }
      if (!conversation || !validOutputName(filename, 'connector')) throw new ConnectorInputError('当前成果位置或文件名无效。')
      return save(conversation.relativePath + '/' + filename, bytes, signal, true)
    },
    ...(planned.size ? { async publishPlanned(id: string, bytes: Uint8Array, signal: AbortSignal) {
      const path = planned.get(id)
      if (!path || !isSafeDeliveryPath(path) || !path.toLowerCase().endsWith('.xlsx')) throw new ConnectorInputError('请指定当前节点已规划的 Excel 交付物 ID。')
      return save(path, bytes, signal, false)
    } } : {}),
  }
}

const preparationSignal = (signal?: AbortSignal) => AbortSignal.any([AbortSignal.timeout(SCHEDULED_CONNECTOR_PREPARE_MS), ...(signal ? [signal] : [])]);
export function scheduledConnectorOperationKey(name: string, input: Record<string, unknown>): string {
    const canonical = JSON.stringify([name, input], (_key, value: unknown) => {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
        return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
    });
    return createHash('sha256').update(canonical).digest('hex');
}
function rejected(error: unknown, signal?: AbortSignal): ConnectorCommandResult {
    const failure = signal?.aborted ? new ScheduledConnectorError('cancelled') : error instanceof ConnectorInputError ? error : new ScheduledConnectorError('unavailable');
    return { text: `调用未执行：${failure.message}`, isError: true, notExecuted: true,
        ...(failure instanceof ScheduledConnectorError ? { connectorFailure: failure.reason,
            scheduledReason: failure.reason === 'unavailable' ? 'connection-unavailable' : failure.reason === 'cancelled' ? 'cancelled' : 'scope-unverified' } : {}) };
}
function attachScheduled(runtime: McpRuntime, rawCatalog: ScheduledConnectorCatalog, workspaceDir: string, scheduled: ScheduledToolExecution, resolveBinding: NonNullable<PiAgentSessionConfig['resolveConnectorBindingFor']>, registerCloudDocument?: PiAgentSessionConfig['registerCloudDocument'], mailFiles?: ConnectorFileReader, output?: ConnectorWorkspaceOutput): McpRuntime {
    const catalog = scheduledConnectorCatalogSchema.parse(rawCatalog);
    const entries = new Map(catalog.connectors.map(entry => [entry.id, entry]));
    const bindings = new Map<ConnectorId, ConnectorBinding>();
    const remoteRuntimes = new Map<ConnectorId, McpRuntime>();
    const permissions = new Map(runtime.permissions);
    const executors = new Set(runtime.scheduledConnectorExecutors);
    const names = new Set<string>();
    const descriptors = catalog.connectors.flatMap(entry => entry.tools);
    const remoteEntries = catalog.connectors.filter(entry => entry.authorization?.remote && !entry.tools.some(tool => tool.kind === 'mcp'));
    const validator = new Ajv({ allErrors: true, addUsedSchema: false, formats: {
        int32: { type: 'number', validate: (value: number) => Number.isInteger(value) && value >= -2147483648 && value <= 2147483647 },
    } });
    const validateRemoteInput = (descriptor: ScheduledConnectorTool, params: Record<string, unknown>): ConnectorCommandResult | undefined => {
        let validate: ReturnType<typeof validator.compile>;
        try { validate = validator.compile(descriptor.parameters); }
        catch {
            const message = '连接器提供的工具参数定义不受支持，未执行该工具。';
            return { text: message, failureMessage: message, isError: true, notExecuted: true };
        }
        if (!validate(params)) {
            const message = '连接器参数不符合工具契约。';
            return { text: message, failureMessage: message, isError: true, notExecuted: true };
        }
    };
    const reserve = (name: string) => {
        if (permissions.has(name))
            throw new Error(`Scheduled connector tool name collision: ${name}`);
        permissions.set(name, 'auto-approve');
        names.add(name);
    };
    for (const descriptor of descriptors) {
        reserve(descriptor.name);
        if (descriptor.kind === 'command' && descriptor.commandKind === 'execute' || descriptor.kind === 'mcp' && !descriptor.readOnly)
            executors.add(descriptor.name);
    }
    const active = async (signal?: AbortSignal) => {
        if (signal?.aborted || scheduled.isActive && !await scheduled.isActive(signal))
            throw new ScheduledConnectorError('cancelled');
    };
    const bindingFor = async (id: ConnectorId, signal: AbortSignal): Promise<ConnectorBinding> => {
        const expected = entries.get(id);
        if (!expected?.authorization)
            throw new ScheduledConnectorError('authorization-changed');
        await active(signal);
        const binding = bindings.get(id) ?? await waitWithSignal(resolveBinding(id, signal), signal);
        if (!binding)
            throw new ScheduledConnectorError('unavailable');
        if (binding.revision !== expected.revision)
            throw new ScheduledConnectorError('authorization-changed');
        await waitWithSignal(binding.scheduled?.assertCurrent() ?? Promise.resolve(), signal);
        await active(signal);
        bindings.set(id, binding);
        return binding;
    };
    const remoteRuntime = async (id: ConnectorId, binding: ConnectorBinding, directory: ScheduledConnectorTool[], signal: AbortSignal): Promise<McpRuntime> => {
        const cached = remoteRuntimes.get(id);
        if (cached)
            return cached;
        const toolNamespace = (serverName: string) => scheduledMcpServerName(id, serverName);
        const byServer = new Map<string, Tool[]>();
        for (const item of directory) {
            const server = binding.servers.find(server => server.name === item.serverName);
            const original = item.originalToolName;
            if (!original || !server?.enabledTools.includes(original) || mcpToolName(toolNamespace(server.name), original) !== item.name ||
                (binding.remoteReadOnlyTools?.[server.name]?.includes(original) === true) !== item.readOnly)
                throw new ScheduledConnectorError('authorization-changed');
            const tools = byServer.get(server.name) ?? [];
            const metadata = ToolSchema.safeParse({ name: original, description: item.description, inputSchema: item.parameters });
            if (!metadata.success)
                throw new ScheduledConnectorError('authorization-changed');
            tools.push(metadata.data);
            byServer.set(server.name, tools);
        }
        const pending = createMcpRuntime(binding.servers, workspaceDir, new Map(binding.servers.map(server => [server.name, binding])),
            undefined, { signal, directory: byServer, toolNamespace });
        try {
            const result = await waitWithSignal(pending, signal);
            signal.throwIfAborted();
            remoteRuntimes.set(id, result);
            return result;
        }
        catch (error) {
            void pending.then(value => value.dispose(), () => { });
            throw error;
        }
    };
    const toResult = (descriptor: ScheduledConnectorTool, value: ConnectorCommandResult): McpToolResult => ({ content: [{ type: 'text', text: value.text }],
        details: { serverName: descriptor.connectorId, toolName: descriptor.name, isError: value.isError,
            ...(descriptor.kind === 'mcp' && descriptor.readOnly && !value.isError ? { scheduledReadOnly: true as const } : {}),
            ...(value.executionUncertain ? { executionUncertain: true as const } : {}), ...(value.notExecuted ? { notExecuted: true as const } : {}),
            ...(value.failureMessage ? { failureMessage: value.failureMessage } : {}),
            ...(value.connectorFailure ? { connectorFailure: value.connectorFailure } : {}),
            ...(value.scheduledReason ? { scheduledReason: value.scheduledReason } : {}),
            ...(value.delivery ? { deliveryConfirmation: value.delivery.confirmation } : {}),
            ...(value.scheduledAttachmentSha256 ? { scheduledAttachmentSha256: value.scheduledAttachmentSha256 } : {}) } });
    const execute = async (descriptor: ScheduledConnectorTool, callId: string, params: Record<string, unknown>, signal?: AbortSignal, prepared?: {
        binding: ConnectorBinding;
        directory: ScheduledConnectorTool[];
        signal: AbortSignal;
    }): Promise<McpToolResult> => {
        let dispatched = false;
        const preparation = prepared?.signal ?? preparationSignal(signal);
        const beforeDispatch = async (binding: ConnectorBinding) => {
            const check = async () => { await active(signal); await binding.scheduled?.assertCurrent(); await active(signal); };
            await waitWithSignal(check(), preparation);
            preparation.throwIfAborted();
            signal?.throwIfAborted();
            dispatched = true;
        };
        try {
            await waitWithSignal(active(signal), preparation);
            const binding = prepared?.binding ?? await bindingFor(descriptor.connectorId, preparation);
            if (descriptor.kind === 'mcp') {
                const invalid = validateRemoteInput(descriptor, params);
                if (invalid) return toResult(descriptor, invalid);
                const directory = prepared?.directory ?? descriptors.filter(item => item.connectorId === descriptor.connectorId && item.kind === 'mcp');
                const remote = await remoteRuntime(descriptor.connectorId, binding, directory, preparation);
                const tool = remote.tools.find(item => item.name === descriptor.name);
                if (!tool)
                    throw new ScheduledConnectorError('authorization-changed');
                if (descriptor.readOnly) {
                    await beforeDispatch(binding);
                    const read = await tool.execute(callId, params, signal);
                    const { executionUncertain: _ignored, ...details } = read.details;
                    await scheduled.recordQuery?.(descriptor.name, undefined, { ...details, text: read.content.map(item => item.text).join('\n') }, signal);
                    return { ...read, details: { ...details, scheduledReadOnly: true } };
                }
                await waitWithSignal(active(signal), preparation);
                preparation.throwIfAborted();
                const receipt = binding.remoteDeliveryReceipts?.[descriptor.serverName!]?.[descriptor.originalToolName!];
                const value = await scheduled.submit(descriptor.name, {
                    identity: ['remote', descriptor.connectorId, descriptor.serverName, descriptor.originalToolName, params],
                    recordSuccessfulQuery: true,
                }, signal, async () => {
                    try {
                        await beforeDispatch(binding);
                    }
                    catch (error) {
                        return rejected(error, signal);
                    }
                    const raw = await tool.execute(callId, params, signal);
                    const result: ConnectorCommandResult = { text: raw.content.map(item => item.text).join('\n'), isError: raw.details.isError,
                        executionUncertain: raw.details.executionUncertain, notExecuted: raw.details.notExecuted };
                    if (!result.isError && !result.executionUncertain && receipt) {
                        try {
                            result.delivery = receipt(params, raw);
                        }
                        catch { /* Receipt metadata must not turn a successful remote write into a failure. */ }
                    }
                    return result;
                });
                return toResult(descriptor, value);
            }
            const provider = binding.commands?.find(item => item.id === descriptor.connectorId && !item.requiresWorkspaceOutput);
            if (!provider)
                throw new ScheduledConnectorError('authorization-changed');
            if (descriptor.commandKind !== 'execute') {
                const parsed = pathInput.safeParse(params);
                if (!parsed.success) throw new ConnectorInputError('连接器工具参数必须是包含有效字符串 path 的对象。');
                const { path } = parsed.data;
                await beforeDispatch(binding);
                return toResult(descriptor, descriptor.commandKind === 'reference'
                    ? { text: await provider.reference(path, signal), isError: false } : await provider.schema(path, signal));
            }
            const parsed = executeInput(provider.id).safeParse(params);
            if (!parsed.success)
                throw new ConnectorInputError('连接器参数不符合工具契约。');
            const args = parsed.data.args;
            let readOnly = provider.isScheduledReadOnly?.(args) === true || provider.evaluateCommand?.(args)?.kind === 'read';
            const invoke = async (isScheduled?: true) => {
                try {
                    await beforeDispatch(binding);
                }
                catch (error) {
                    return rejected(error, signal);
                }
                return provider.execute(args, workspaceDir, signal, isScheduled, provider.optionalWorkspaceOutput ? output : undefined, provider.id === 'mail-assistant' || provider.id === 'wecom' ? mailFiles : undefined);
            };
            let value: ConnectorCommandResult;
            if (readOnly) {
                value = await invoke();
                await scheduled.recordQuery?.(descriptor.name, queryAction(provider, args), value, signal);
            } else {
                preparation.throwIfAborted();
                const operation = provider.scheduledOperation?.(args) ?? { identity: ['command', descriptor.connectorId, args] };
                value = await scheduled.submit(descriptor.name, operation, signal, () => invoke(true));
                readOnly = value.notExecuted === true && (value.scheduledReason === 'read-diagnostic-rejected' ||
                    (operation.diagnostic === true && value.scheduledReason === 'diagnostic-rejected'));
            }
            if (!value.isError && !value.executionUncertain && value.cloudDocument && registerCloudDocument && !signal?.aborted) {
                try {
                    await registerCloudDocument(value.cloudDocument, signal);
                }
                catch {
                    value = { ...value, text: `${value.text}\n云文档已创建，但未能登记到产出结果；请使用返回的在线链接，不要重复创建。` };
                }
            }
            const response = toResult(descriptor, value);
            if (readOnly)
                response.details.scheduledReadOnly = true;
            return response;
        }
        catch (error) {
            if (dispatched && descriptor.kind === 'mcp' && descriptor.readOnly) {
                const message = '只读查询结果无法核实，请查看查询记录。';
                const result = toResult(descriptor, { text: message, isError: true, failureMessage: message });
                result.details.scheduledReadOnly = true;
                return result;
            }
            return toResult(descriptor, dispatched
                ? { text: '连接器调用结果无法确认；如涉及写入，请先核实，不要重复执行。', isError: true, executionUncertain: true }
                : rejected(error, signal));
        }
    };
    const tools: McpRuntime['tools'] = descriptors.map(descriptor => ({ name: descriptor.name, label: descriptor.label,
        description: descriptor.description, promptSnippet: descriptor.promptSnippet, parameters: Type.Unsafe<Record<string, unknown>>(descriptor.parameters),
        executionMode: 'sequential', execute: (id, params, signal) => execute(descriptor, id, params, signal) }));
    for (const entry of remoteEntries)
        for (const kind of ['discover', 'call'] as const) {
            const name = `${toolPrefix(entry.id)}_${kind}`;
            reserve(name);
            if (kind === 'call')
                executors.add(name);
            const description = kind === 'discover' ? `获取 ${entry.id} 已授权远程工具的名称、参数和只读标记。` : `调用 ${entry.id} 已授权目录中的工具。只读任务使用目录标记 readOnly=true 的工具。只读查询失败时可以选用其他已授权的只读查询。`;
            const placeholder: ScheduledConnectorTool = { connectorId: entry.id, kind: 'command', commandKind: 'schema', name, label: description, description, promptSnippet: description, parameters: {} };
            tools.push({ name, label: description, description, promptSnippet: description, executionMode: 'sequential',
                parameters: Type.Unsafe<Record<string, unknown>>(kind === 'discover'
                    ? { type: 'object', properties: {}, additionalProperties: false }
                    : { type: 'object', properties: { tool: { type: 'string' }, args: { type: 'object', additionalProperties: true } }, required: ['tool', 'args'], additionalProperties: false }),
                async execute(callId, params, signal) {
                    const preparation = preparationSignal(signal);
                    try {
                        await waitWithSignal(active(signal), preparation);
                        const binding = await bindingFor(entry.id, preparation);
                        if (!binding.scheduled)
                            throw new ScheduledConnectorError('unavailable');
                        const directory = await waitWithSignal(binding.scheduled.directory(preparation), preparation);
                        preparation.throwIfAborted();
                        if (kind === 'discover')
                            return toResult(placeholder, { text: JSON.stringify(directory.map(item => ({
                                tool: item.name, description: item.description, parameters: item.parameters, readOnly: item.readOnly === true,
                            }))), isError: false });
                        const input = remoteInput.safeParse(params);
                        const target = input.success ? directory.find(item => item.name === input.data.tool) : undefined;
                        if (!input.success || !target)
                            throw new ConnectorInputError('工具不在授权目录内，或参数不符合工具契约。');
                        return execute(target, callId, input.data.args, signal, { binding, directory, signal: preparation });
                    }
                    catch (error) {
                        return toResult(placeholder, rejected(error, signal));
                    }
                },
            });
        }
    return { ...runtime, tools: [...runtime.tools, ...tools], permissions, scheduledConnectorExecutors: executors, scheduledConnectorNames: names,
        evaluateConnectorCommand(toolName, input) {
            const descriptor = descriptors.find(item => item.kind === 'command' && item.commandKind === 'execute' && item.name === toolName);
            const provider: ConnectorCommandBinding | undefined = descriptor ? bindings.get(descriptor.connectorId)?.commands?.find(item => item.id === descriptor.connectorId) : undefined;
            if (!provider) return;
            const parsed = executeInput(provider.id).safeParse(input);
            if (parsed.success)
                return provider?.evaluateCommand?.(parsed.data.args);
        },
        async dispose() {
            await Promise.allSettled([...remoteRuntimes.values()].map(remote => remote.dispose()));
            await runtime.dispose();
        },
    };
}
export function attachConnectorTools(runtime: McpRuntime, binding: ConnectorBinding | undefined, workspaceDir: string, scheduled?: ScheduledToolExecution, registerCloudDocument?: PiAgentSessionConfig['registerCloudDocument'], catalog?: ScheduledConnectorCatalog, resolveBinding?: PiAgentSessionConfig['resolveConnectorBindingFor'], output?: ConnectorWorkspaceOutput, mailFiles?: ConnectorFileReader): McpRuntime {
    if (catalog && scheduled && resolveBinding)
        return attachScheduled(runtime, catalog, workspaceDir, scheduled, resolveBinding, registerCloudDocument, mailFiles, output);
    if (!binding)
        return runtime;
    const permissions = new Map(runtime.permissions);
    const scheduledConnectorExecutors = new Set(runtime.scheduledConnectorExecutors);
    const remote = new Map(binding.servers.flatMap(server => server.enabledTools.map(name => [mcpToolName(server.name, name), {
            readOnly: binding.remoteReadOnlyTools?.[server.name]?.includes(name) === true,
            readDelivery: binding.remoteDeliveryReceipts?.[server.name]?.[name],
        }] as const)));
    const remoteTools = runtime.tools.map(tool => {
        const bound = remote.get(tool.name);
        if (!scheduled || !bound)
            return tool;
        scheduledConnectorExecutors.add(tool.name);
        return { ...tool, async execute(id: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<McpToolResult> {
                if (scheduled.isActive && !await scheduled.isActive(signal))
                    return { content: [{ type: 'text', text: '本次定时任务已停止，未调用连接器。' }], details: { serverName: 'connector', toolName: tool.name, isError: true, notExecuted: true } };
                if (bound.readOnly) {
                    const read = await tool.execute(id, params, signal);
                    await scheduled.recordQuery?.(tool.name, undefined, { ...read.details, text: read.content.map(item => item.text).join('\n') }, signal);
                    const { executionUncertain: _ignored, ...details } = read.details;
                    return { ...read, details: { ...details, scheduledReadOnly: true } };
                }
                const outcome = await scheduled.submit(tool.name, { identity: ['remote', params], recordSuccessfulQuery: true }, signal, async () => {
                    const raw = await tool.execute(id, params, signal);
                    const result: ConnectorCommandResult = { text: raw.content.map(item => item.text).join('\n'), isError: raw.details.isError,
                        executionUncertain: raw.details.executionUncertain, notExecuted: raw.details.notExecuted };
                    if (!result.isError && !result.executionUncertain && bound.readDelivery) {
                        try {
                            result.delivery = bound.readDelivery(params, raw);
                        }
                        catch { /* Receipt metadata must not turn a successful remote write into a failure. */ }
                    }
                    return result;
                });
                return { content: [{ type: 'text', text: outcome.text }], details: { serverName: 'connector', toolName: tool.name, isError: outcome.isError,
                        ...(outcome.notExecuted ? { notExecuted: true as const } : {}), ...(outcome.executionUncertain ? { executionUncertain: true as const } : {}),
                        ...(outcome.scheduledReason ? { scheduledReason: outcome.scheduledReason } : {}),
                        ...(outcome.delivery ? { deliveryConfirmation: outcome.delivery.confirmation } : {}) } };
            } };
    });
    const tools = (binding.commands ?? []).flatMap(provider => {
        if (provider.requiresWorkspaceOutput && (!output || scheduled)) return [];
        const tool = (kind: 'reference' | 'schema' | 'execute') => {
            const name = `${toolPrefix(provider.id)}_${kind}`;
            permissions.set(name, kind === 'execute' ? 'confirm-each' : 'auto-approve');
            if (scheduled && kind === 'execute')
                scheduledConnectorExecutors.add(name);
            const field = kind === 'execute' ? 'args' : 'path';
            return { name, label: `${provider.name}：${kind}`, description: provider.instructions[kind], promptSnippet: provider.instructions[kind],
                parameters: Type.Unsafe<Record<string, unknown>>({ type: 'object', properties: { [field]: kind === 'execute' ? { type: 'array', minItems: connectorCommandMinArgs(provider.id), maxItems: 128, items: { type: 'string', maxLength: 64000 } } : { type: 'string', minLength: 1, maxLength: 256 } }, required: [field], additionalProperties: false }),
                executionMode: 'sequential' as const,
                async execute(_id: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<McpToolResult> {
                    let readOnly = false;
                    const response = (value: ConnectorCommandResult): McpToolResult => ({ content: [{ type: 'text', text: value.text }], details: { serverName: provider.id, toolName: name, isError: value.isError,
                            ...(scheduled && readOnly ? { scheduledReadOnly: true as const } : {}), ...(value.notExecuted ? { notExecuted: true as const } : {}),
                            ...(value.executionUncertain ? { executionUncertain: true as const } : {}), ...(value.scheduledAttachmentSha256 ? { scheduledAttachmentSha256: value.scheduledAttachmentSha256 } : {}),
                            ...(value.scheduledReason ? { scheduledReason: value.scheduledReason } : {}),
                            ...(value.delivery ? { deliveryConfirmation: value.delivery.confirmation } : {}) } });
                    try {
                        if (scheduled?.isActive && !await scheduled.isActive(signal)) throw new ScheduledConnectorError('cancelled');
                        let value: ConnectorCommandResult;
                        if (kind === 'execute') {
                            const parsed = executeInput(provider.id).safeParse(params);
                            if (!parsed.success) throw new ConnectorInputError('连接器工具参数必须是包含字符串数组 args 的对象。');
                            const { args } = parsed.data;
                            readOnly = provider.isScheduledReadOnly?.(args) === true || provider.evaluateCommand?.(args)?.kind === 'read';
                            if (scheduled && !readOnly) {
                                const operation = provider.scheduledOperation?.(args) ?? { identity: ['command', args] };
                                value = await scheduled.submit(name, operation, signal, () => provider.execute(args, workspaceDir, signal, true, provider.optionalWorkspaceOutput ? output : undefined, provider.id === 'mail-assistant' || provider.id === 'wecom' ? mailFiles : undefined));
                                readOnly = value.notExecuted === true && (value.scheduledReason === 'read-diagnostic-rejected' ||
                                    (operation.diagnostic === true && value.scheduledReason === 'diagnostic-rejected'));
                            } else {
                                value = await provider.execute(args, workspaceDir, signal, undefined, provider.requiresWorkspaceOutput || provider.optionalWorkspaceOutput ? output : undefined, provider.id === 'mail-assistant' || provider.id === 'wecom' ? mailFiles : undefined);
                                if (readOnly) await scheduled?.recordQuery?.(name, queryAction(provider, args), value, signal);
                            }
                        } else {
                            const parsed = pathInput.safeParse(params);
                            if (!parsed.success) throw new ConnectorInputError('连接器工具参数必须是包含字符串 path 的对象。');
                            value = kind === 'reference' ? { text: await provider.reference(parsed.data.path, signal), isError: false }
                                : await provider.schema(parsed.data.path, signal);
                        }
                        if (kind === 'execute' && !value.isError && !value.executionUncertain && value.cloudDocument && registerCloudDocument && !signal?.aborted) {
                            try { await registerCloudDocument(value.cloudDocument, signal) }
                            catch { value = { ...value, text: `${value.text}\n云文档已创建，但未能登记到产出结果；请使用返回的在线链接，不要重复创建。` } }
                        }
                        return response(value)
                    } catch (error) {
                        if (error instanceof ConnectorInputError) {
                            return response({ text: `调用未执行：${error.message} 这不表示账号已断开。`, isError: true, notExecuted: true });
                        }
                        if (error instanceof ScheduledConnectorError) {
                            return response({ text: `调用未执行：${error.message}`, isError: true, notExecuted: true });
                        }
                        if (kind === 'execute' && !readOnly) {
                            return response({ text: '连接器调用结果无法确认；如涉及写入，请先核实，不要重复执行。', isError: true, executionUncertain: true });
                        }
                        return response({ text: `${provider.name}调用未完成，请核对官方说明和连接状态。`, isError: true });
                    }
                },
            };
        };
        return [tool('reference'), tool('schema'), tool('execute')];
    });
    const parallelReadTools = new Set([...remote].filter(([, bound]) => bound.readOnly).map(([name]) => name));
    for (const provider of binding.commands ?? []) {
        parallelReadTools.add(toolPrefix(provider.id) + '_reference');
        parallelReadTools.add(toolPrefix(provider.id) + '_schema');
    }
    return { ...runtime, tools: [...remoteTools, ...tools], permissions, scheduledConnectorExecutors, parallelReadTools,
        isConnectorTool: name => remote.has(name) || tools.some(tool => tool.name === name) || runtime.isConnectorTool?.(name) === true,
        readOnlyConnectorTool: (name, input) => remote.get(name)?.readOnly === true || (binding.commands ?? []).some(provider =>
            name === `${toolPrefix(provider.id)}_reference` || name === `${toolPrefix(provider.id)}_schema`) ||
            runtime.readOnlyConnectorTool?.(name, input) === true,
        connectorWriteIdentity(toolName, input) {
            const provider = binding.commands?.find(command => `${toolPrefix(command.id)}_execute` === toolName);
            if (!provider) return runtime.connectorWriteIdentity?.(toolName, input);
            const parsed = executeInput(provider.id).safeParse(input);
            if (!parsed.success) return undefined;
            const operation = provider.scheduledOperation?.(parsed.data.args);
            return operation?.replayIdentity ?? operation?.identity;
        },
        evaluateConnectorCommand(toolName, input) {
            const provider = binding.commands?.find(command => `${toolPrefix(command.id)}_execute` === toolName);
            if (!provider) return runtime.evaluateConnectorCommand?.(toolName, input);
            const parsed = executeInput(provider.id).safeParse(input);
            if (parsed.success) return provider.evaluateCommand?.(parsed.data.args);
        },
    };
}
