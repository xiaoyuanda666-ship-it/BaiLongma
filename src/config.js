import './network-proxy.js'
import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import { paths } from './paths.js'
import { nowTimestamp } from './time.js'
import { getPrivateLanAddresses } from './lan-access.js'
import {
  DEFAULT_DOUBAO_VOICE_ID,
  DEFAULT_TTS_PROVIDER,
  normalizeDoubaoSpeechRate,
} from './voice/tts-defaults.js'
import { getLLMProtocol } from './llm-protocol.js'
import { DEFAULT_LLM_API_FORMAT, normalizeLLMApiFormat } from './llm-api-format.js'
import { resolveModelCatalog } from './model-catalog.js'

export const DEEPSEEK_PROVIDER = 'deepseek'
export const MINIMAX_PROVIDER = 'minimax'
export const OPENAI_PROVIDER = 'openai'
export const QWEN_PROVIDER = 'qwen'
export const MOONSHOT_PROVIDER = 'moonshot'
export const ZHIPU_PROVIDER = 'zhipu'
export const MIMO_PROVIDER = 'mimo'
export const LLM_API_FORMAT = DEFAULT_LLM_API_FORMAT

export const DEFAULT_DEEPSEEK_MODEL = 'deepseek-v4-pro'
export const DEFAULT_MINIMAX_MODEL = 'MiniMax-M2.7'
export const DEFAULT_OPENAI_MODEL = 'gpt-5.5'
export const DEFAULT_QWEN_MODEL = 'qwen-turbo'
export const DEFAULT_MOONSHOT_MODEL = 'kimi-k2.6'
export const DEFAULT_ZHIPU_MODEL = 'glm-5.1'
export const DEFAULT_MIMO_MODEL = 'mimo-v2.5-pro'

export const CONTEXT_MESSAGE_LIMIT_MIN = 1
export const CONTEXT_MESSAGE_LIMIT_MAX = 40
export const DEFAULT_CONTEXT_MESSAGE_LIMIT = 20
export const CONTEXT_TOOL_LIMIT_MIN = 0
export const DEFAULT_CONTEXT_TOOL_LIMIT = 5

const BAILONGMA_CHROME_BROWSER_TOOLS = Object.freeze([
  'browser_navigate',
  'browser_navigate_back',
  'browser_navigate_forward',
  'browser_reload',
  'browser_snapshot',
  'browser_find',
  'browser_click',
  'browser_type',
  'browser_fill_form',
  'browser_select_option',
  'browser_press_key',
  'browser_hover',
  'browser_drag',
  'browser_wait_for',
  'browser_handle_dialog',
  'browser_tabs',
  'browser_take_screenshot',
  'browser_console_messages',
  'browser_resize',
  'browser_close',
])

const LEGACY_BLOCKED_TOOL_MIGRATIONS = Object.freeze({
  // Keep the former UI key readable so an existing security configuration
  // still blocks the same public browser_* authority after the migration.
  playwright_browser: BAILONGMA_CHROME_BROWSER_TOOLS,
  chrome_devtools_browser: BAILONGMA_CHROME_BROWSER_TOOLS,
  web_search: BAILONGMA_CHROME_BROWSER_TOOLS,
  web_read: BAILONGMA_CHROME_BROWSER_TOOLS,
  fetch_url: BAILONGMA_CHROME_BROWSER_TOOLS,
  browser_read: BAILONGMA_CHROME_BROWSER_TOOLS,
  exec_command: ['run_command'],
  exec_quick_command: ['run_command'],
  exec_task_command: ['run_command'],
  exec_background_command: ['run_command'],
  browser_open: ['browser_navigate'],
  browser_inspect: ['browser_snapshot', 'browser_find'],
  browser_act: [
    'browser_click',
    'browser_type',
    'browser_fill_form',
    'browser_select_option',
    'browser_press_key',
    'browser_hover',
    'browser_drag',
    'browser_wait_for',
    'browser_handle_dialog',
    'browser_resize',
  ],
})

export const DEEPSEEK_MODELS = [
  {
    id: 'deepseek-v4-flash',
    label: 'deepseek-v4-flash',
    deprecated: false,
  },
  {
    id: 'deepseek-v4-pro',
    label: 'deepseek-v4-pro',
    deprecated: false,
  },
  {
    id: 'deepseek-chat',
    label: 'deepseek-chat (deprecated 2026/07/24)',
    deprecated: true,
  },
  {
    id: 'deepseek-reasoner',
    label: 'deepseek-reasoner (deprecated 2026/07/24)',
    deprecated: true,
  },
]

export const MINIMAX_MODELS = [
  {
    id: 'MiniMax-M2.7',
    label: 'MiniMax-M2.7',
    deprecated: false,
  },
  {
    id: 'MiniMax-M1',
    label: 'MiniMax-M1',
    deprecated: false,
  },
]

export const OPENAI_MODELS = [
  {
    id: 'gpt-5.5',
    label: 'GPT-5.5',
    deprecated: false,
  },
  {
    id: 'gpt-5.5-2026-04-23',
    label: 'GPT-5.5 (2026-04-23)',
    deprecated: false,
  },
  {
    id: 'gpt-5.4',
    label: 'GPT-5.4',
    deprecated: false,
  },
  {
    id: 'gpt-5.4-2026-03-05',
    label: 'GPT-5.4 (2026-03-05)',
    deprecated: false,
  },
  {
    id: 'gpt-5.4-mini',
    label: 'GPT-5.4 mini',
    deprecated: false,
  },
  {
    id: 'gpt-5.4-nano',
    label: 'GPT-5.4 nano',
    deprecated: false,
  },
  {
    id: 'gpt-5.3-chat-latest',
    label: 'GPT-5.3 Chat latest',
    deprecated: false,
  },
  {
    id: 'gpt-5.2',
    label: 'GPT-5.2',
    deprecated: false,
  },
  {
    id: 'gpt-5.2-chat-latest',
    label: 'GPT-5.2 Chat latest',
    deprecated: true,
  },
  {
    id: 'gpt-5.1',
    label: 'GPT-5.1',
    deprecated: false,
  },
  {
    id: 'gpt-5.1-chat-latest',
    label: 'GPT-5.1 Chat latest',
    deprecated: false,
  },
  {
    id: 'gpt-5',
    label: 'GPT-5',
    deprecated: false,
  },
  {
    id: 'gpt-5-chat-latest',
    label: 'GPT-5 Chat latest',
    deprecated: true,
  },
  {
    id: 'gpt-5-mini',
    label: 'GPT-5 mini',
    deprecated: false,
  },
  {
    id: 'gpt-5-nano',
    label: 'GPT-5 nano',
    deprecated: false,
  },
  {
    id: 'gpt-4.1',
    label: 'GPT-4.1',
    deprecated: false,
  },
  {
    id: 'gpt-4.1-mini',
    label: 'GPT-4.1 mini',
    deprecated: false,
  },
  {
    id: 'gpt-4.1-nano',
    label: 'GPT-4.1 nano',
    deprecated: false,
  },
  {
    id: 'gpt-4o',
    label: 'GPT-4o',
    deprecated: false,
  },
  {
    id: 'gpt-4o-mini',
    label: 'GPT-4o mini',
    deprecated: false,
  },
  {
    id: 'o3',
    label: 'o3',
    deprecated: false,
  },
  {
    id: 'o4-mini',
    label: 'o4-mini',
    deprecated: false,
  },
]

export const QWEN_MODELS = [
  {
    id: 'qwen-turbo',
    label: 'qwen-turbo',
    deprecated: false,
  },
  {
    id: 'qwen-plus',
    label: 'qwen-plus',
    deprecated: false,
  },
]

export const MOONSHOT_MODELS = [
  {
    id: 'kimi-k2.7-code',
    label: 'kimi-k2.7-code',
    deprecated: false,
  },
  {
    id: 'kimi-k2.7-code-highspeed',
    label: 'kimi-k2.7-code-highspeed',
    deprecated: false,
  },
  {
    id: 'kimi-k2.6',
    label: 'kimi-k2.6',
    deprecated: false,
  },
  {
    id: 'kimi-k2.5',
    label: 'kimi-k2.5',
    deprecated: false,
  },
  {
    id: 'moonshot-v1-32k',
    label: 'moonshot-v1-32k',
    deprecated: false,
  },
  {
    id: 'moonshot-v1-128k',
    label: 'moonshot-v1-128k',
    deprecated: false,
  },
  {
    id: 'moonshot-v1-8k',
    label: 'moonshot-v1-8k',
    deprecated: false,
  },
  {
    id: 'moonshot-v1-8k-vision-preview',
    label: 'moonshot-v1-8k-vision-preview',
    deprecated: false,
  },
  {
    id: 'moonshot-v1-32k-vision-preview',
    label: 'moonshot-v1-32k-vision-preview',
    deprecated: false,
  },
  {
    id: 'moonshot-v1-128k-vision-preview',
    label: 'moonshot-v1-128k-vision-preview',
    deprecated: false,
  },
  {
    id: 'kimi-k2-thinking',
    label: 'kimi-k2-thinking (deprecated)',
    deprecated: true,
  },
]

export const ZHIPU_MODELS = [
  {
    id: 'glm-5.1',
    label: 'glm-5.1',
    deprecated: false,
  },
  {
    id: 'glm-5-turbo',
    label: 'glm-5-turbo',
    deprecated: false,
  },
  {
    id: 'glm-5',
    label: 'glm-5',
    deprecated: false,
  },
  {
    id: 'glm-4.7',
    label: 'glm-4.7',
    deprecated: false,
  },
  {
    id: 'glm-4.7-flash',
    label: 'glm-4.7-flash',
    deprecated: false,
  },
  {
    id: 'glm-4.7-flashx',
    label: 'glm-4.7-flashx',
    deprecated: false,
  },
  {
    id: 'glm-4.6',
    label: 'glm-4.6',
    deprecated: false,
  },
  {
    id: 'glm-4.5-air',
    label: 'glm-4.5-air',
    deprecated: false,
  },
  {
    id: 'glm-4.5-airx',
    label: 'glm-4.5-airx',
    deprecated: false,
  },
  {
    id: 'glm-4.5-flash',
    label: 'glm-4.5-flash',
    deprecated: false,
  },
  {
    id: 'glm-5.1-highspeed',
    label: 'glm-5.1-highspeed (limited access)',
    deprecated: false,
  },
  {
    id: 'glm-4-flash-250414',
    label: 'glm-4-flash-250414',
    deprecated: false,
  },
  {
    id: 'glm-4-flashx-250414',
    label: 'glm-4-flashx-250414',
    deprecated: false,
  },
]

export const MIMO_MODELS = [
  {
    id: 'mimo-v2.5-pro',
    label: 'MiMo-V2.5-Pro',
    deprecated: false,
  },
  {
    id: 'mimo-v2.5',
    label: 'MiMo-V2.5',
    deprecated: false,
  },
  {
    id: 'mimo-v2-pro',
    label: 'MiMo-V2-Pro',
    deprecated: false,
  },
  {
    id: 'mimo-v2-flash',
    label: 'MiMo-V2-Flash',
    deprecated: false,
  },
  {
    // 极速版：保留为可选项，非默认首选（小米平台暂无此官方 ID，调用失败会自动降级到上面的真实模型）
    id: 'MiMo-V2.5-Pro-UltraSpeed',
    label: 'MiMo-V2.5-Pro-UltraSpeed（极速版）',
    deprecated: false,
  },
]

const PROVIDER_CONFIG = {
  [DEEPSEEK_PROVIDER]: {
    label: 'DeepSeek',
    baseURL: 'https://api.deepseek.com',
    envVar: 'DEEPSEEK_API_KEY',
    models: DEEPSEEK_MODELS,
    defaultModel: DEFAULT_DEEPSEEK_MODEL,
  },
  [MINIMAX_PROVIDER]: {
    label: 'MiniMax',
    baseURL: 'https://api.minimax.chat/v1',
    // 中国区官方 OpenAI-compatible 模型目录；与历史推理 Base URL 分开配置，便于平滑兼容旧 Key。
    modelsURL: [
      'https://api.minimaxi.com/v1/models',
      'https://api.minimax.io/v1/models',
    ],
    envVar: 'MINIMAX_API_KEY',
    models: MINIMAX_MODELS,
    defaultModel: DEFAULT_MINIMAX_MODEL,
  },
  [OPENAI_PROVIDER]: {
    label: 'OpenAI',
    baseURL: 'https://api.openai.com/v1',
    envVar: 'OPENAI_API_KEY',
    models: OPENAI_MODELS,
    defaultModel: DEFAULT_OPENAI_MODEL,
  },
  [QWEN_PROVIDER]: {
    label: 'Qwen',
    baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    // 通用 DashScope 域名可按当前 API Key 查询已授权模型，不要求用户额外填写 Workspace ID。
    modelsURL: 'https://dashscope.aliyuncs.com/api/v1/models/permissions?name=qwen&authorization_scope=AUTHORIZED&action=INFERENCE&page_no=1&page_size=200',
    envVar: 'DASHSCOPE_API_KEY',
    models: QWEN_MODELS,
    defaultModel: DEFAULT_QWEN_MODEL,
  },
  [MOONSHOT_PROVIDER]: {
    label: 'Moonshot',
    baseURL: 'https://api.moonshot.cn/v1',
    envVar: 'MOONSHOT_API_KEY',
    models: MOONSHOT_MODELS,
    defaultModel: DEFAULT_MOONSHOT_MODEL,
  },
  [ZHIPU_PROVIDER]: {
    label: '智谱 GLM',
    baseURL: 'https://open.bigmodel.cn/api/paas/v4',
    // 智谱目前没有在官方 API 文档或 SDK 中公开 models.list；避免把网关的 401 误判为目录能力。
    modelCatalogSupported: false,
    envVar: 'ZHIPU_API_KEY',
    models: ZHIPU_MODELS,
    defaultModel: DEFAULT_ZHIPU_MODEL,
  },
  [MIMO_PROVIDER]: {
    label: '小米 MiMo',
    baseURL: 'https://api.xiaomimimo.com/v1',
    // /models 同时返回对话、ASR、TTS 和音色模型。当前 LLM 链路只接受会产出文本回复的模型；
    // 采用排除明确非对话后缀的方式，未来新增的文本/多模态模型仍会自动进入列表。
    modelFilter: model => !/(?:^|[-_.])(?:asr|tts)(?:[-_.]|$)/i.test(String(model?.id || '')),
    modelsAuth: 'api-key',
    envVar: 'MIMO_API_KEY',
    models: MIMO_MODELS,
    defaultModel: DEFAULT_MIMO_MODEL,
  },
}

const AUTO_PROVIDER = 'auto'
const PROBE_TIMEOUT_MS = 12000

function normalizeModel(model, provider = DEEPSEEK_PROVIDER) {
  const pConfig = PROVIDER_CONFIG[provider] || PROVIDER_CONFIG[DEEPSEEK_PROVIDER]
  const value = String(model || '').trim()
  if (value) return value
  return pConfig.defaultModel
}

function withCurrentModel(models, model) {
  const value = String(model || '').trim()
  if (!value || models.some(m => m?.id === value)) return models
  return [{ id: value, label: `${value} (custom)`, deprecated: false, custom: true }, ...models]
}

function isMoonshotKimiModel(model) {
  return String(model || '').trim().toLowerCase().startsWith('kimi-')
}

export function shouldOmitSamplingForProviderModel(provider, model) {
  if (provider === OPENAI_PROVIDER && isOpenAIDefaultSamplingModel(model)) return true
  return provider === MOONSHOT_PROVIDER && isMoonshotKimiModel(model)
}

function isOpenAIDefaultSamplingModel(model) {
  const value = String(model || '').trim().toLowerCase()
  return value.startsWith('gpt-5') || /^o\d/.test(value)
}

export function getProviderModelFallbacks(provider, model) {
  const pConfig = PROVIDER_CONFIG[provider]
  if (!pConfig) return String(model || '').trim() ? [String(model).trim()] : []
  const primary = normalizeModel(model, provider)
  if (provider !== MIMO_PROVIDER) return [primary]

  const chain = [primary]
  for (const item of pConfig.models) {
    if (!item?.id || item.deprecated || chain.includes(item.id)) continue
    chain.push(item.id)
  }
  return chain
}

function getProvidersForAutoDetect() {
  return Object.entries(PROVIDER_CONFIG)
}

function getProviderErrorMessage(err) {
  const status = err?.status ?? err?.response?.status
  const message = err?.message || String(err)
  return status ? `${status} ${message}` : message
}

function isProviderAuthError(err) {
  const status = err?.status ?? err?.response?.status
  const message = err?.message || String(err)
  return status === 401 || /unauthoriz|invalid.*api.*key|authentication/i.test(message)
}

function withTimeout(promise, ms, label) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timeout after ${ms}ms`)), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

function buildPingParams(provider, model, apiFormat = DEFAULT_LLM_API_FORMAT, reasoningControl = 'omit') {
  return getLLMProtocol(apiFormat).buildRequest({
    provider,
    model,
    messages: [{ role: 'user', content: 'Reply with exactly: hello' }],
    temperature: 0,
    maxTokens: 32,
    thinking: false,
    reasoningControl,
    omitSampling: shouldOmitSamplingForProviderModel(provider, model),
    stream: false,
  })
}

async function probeProvider(OpenAI, provider, apiKey, requestedModel, apiFormat = DEFAULT_LLM_API_FORMAT) {
  const format = normalizeLLMApiFormat(apiFormat)
  const pConfig = PROVIDER_CONFIG[provider]
  const models = getProviderModelFallbacks(provider, requestedModel)
  const client = new OpenAI({
    apiKey,
    baseURL: pConfig.baseURL,
    timeout: PROBE_TIMEOUT_MS,
  })
  const errors = []
  for (const model of models) {
    try {
      await withTimeout(
        format === 'responses'
          ? client.responses.create(buildPingParams(provider, model, format))
          : client.chat.completions.create(buildPingParams(provider, model, format)),
        PROBE_TIMEOUT_MS,
        provider,
      )
      return { provider, model, pConfig, apiFormat: format }
    } catch (err) {
      if (isProviderAuthError(err)) throw err
      errors.push(`${model}: ${getProviderErrorMessage(err)}`)
    }
  }
  throw new Error(`${provider} validation failed for models ${models.join(', ')}: ${errors.join(' | ')}`)
}

async function detectProvider(OpenAI, apiKey, requestedModel, apiFormat = DEFAULT_LLM_API_FORMAT) {
  const providers = getProvidersForAutoDetect()
  const errors = []

  return await new Promise((resolve, reject) => {
    let pending = providers.length
    for (const [provider] of providers) {
      probeProvider(OpenAI, provider, apiKey, requestedModel, apiFormat)
        .then(resolve)
        .catch((err) => {
          errors.push(`${provider}: ${getProviderErrorMessage(err)}`)
          pending -= 1
          if (pending === 0) {
            reject(new Error(`Could not identify the provider for this API key. Tried: ${providers.map(([name]) => name).join(', ')}. Last errors: ${errors.slice(-3).join(' | ')}`))
          }
        })
    }
  })
}

// 旧版本用过、之后被改名/合并的 provider id → 现行 id。
// 作用：升级后老 config.json 里的旧 provider 名不会再让整份 LLM 配置作废（见下方分块容错加载），
// 而是平滑映射到新名。目前无已知改名，留作扩展点——以后任何 provider 改名都往这里加一行。
const LEGACY_PROVIDER_ALIASES = {
  // 'oldName': MOONSHOT_PROVIDER,
}

function resolveProviderId(provider) {
  const p = String(provider || '').trim()
  if (p === 'custom' || PROVIDER_CONFIG[p]) return p
  return LEGACY_PROVIDER_ALIASES[p] || p
}

function getLlmConfigFile(provider) {
  const p = resolveProviderId(provider)
  if (p !== 'custom' && !PROVIDER_CONFIG[p]) return null
  return path.join(paths.llmConfigDir, `${p}.json`)
}

function readLlmProviderConfig(provider) {
  const file = getLlmConfigFile(provider)
  if (!file) return null
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf-8'))
    return (parsed && typeof parsed === 'object') ? parsed : null
  } catch {
    return null
  }
}

function writeLlmProviderConfig(provider, record) {
  const file = getLlmConfigFile(provider)
  if (!file) throw new Error(`Unsupported provider: "${provider}"`)
  writeJsonObjectFile(file, record)
}

function normalizeReasoningControl(value = 'omit') {
  if (value === 'omit' || value === 'effort') return value
  throw new Error('Unsupported reasoning control: expected "omit" or "effort"')
}

function resolveCustomReasoningControl(value, stored, baseURL, model) {
  if (value !== undefined) return normalizeReasoningControl(value)
  // This is a capability of a saved endpoint/model pair, never a global default.
  return stored?.baseURL?.trim() === baseURL && stored?.model?.trim() === model
    ? normalizeReasoningControl(stored.reasoningControl)
    : 'omit'
}

function resolveLlmRecord(raw, fallbackProvider) {
  if (!raw || typeof raw !== 'object') return null
  let apiFormat
  try { apiFormat = normalizeLLMApiFormat(raw.apiFormat) }
  catch { return null }
  const provider = resolveProviderId(raw.provider || fallbackProvider)
  if (provider === 'custom') {
    if (typeof raw.baseURL !== 'string' || !raw.baseURL.trim()) return null
    if (typeof raw.model !== 'string' || !raw.model.trim()) return null
    return {
      provider,
      apiFormat,
      apiKey: typeof raw.apiKey === 'string' && raw.apiKey ? raw.apiKey : 'none',
      model: raw.model,
      baseURL: raw.baseURL,
      reasoningControl: raw.reasoningControl === 'effort' ? 'effort' : 'omit',
    }
  }
  if (!PROVIDER_CONFIG[provider]) return null
  if (typeof raw.apiKey !== 'string' || !raw.apiKey.trim()) return null
  return { provider, apiFormat, apiKey: raw.apiKey, model: raw.model, baseURL: raw.baseURL }
}

// 只负责把 config.json 解析成对象；文件缺失或损坏才返回 null。
// 不在这里判断 LLM 块是否可用——那是加载逻辑的事，避免"一个字段不合法就丢掉整份文件、
// 连带把 voice/tts/security 等兄弟字段一起重置"（升级后最常见的"配置全没了"根因）。
function readParsedConfig() {
  try {
    if (!fs.existsSync(paths.configFile)) return null
    const parsed = JSON.parse(fs.readFileSync(paths.configFile, 'utf-8'))
    return (parsed && typeof parsed === 'object') ? parsed : null
  } catch {
    return null
  }
}

// 判断旧版 config.json 里的 LLM 块能否直接激活（provider/apiKey/custom 三件套齐全）。
// 返回规整后的 { provider, apiFormat, apiKey, model, baseURL }；不可用则返回 null。
function resolveLegacyStoredLlm(parsed) {
  if (!parsed || !parsed.provider) return null
  return resolveLlmRecord(parsed, parsed.provider)
}

function resolveStoredLlmForProvider(provider) {
  const p = resolveProviderId(provider)
  const record = resolveLlmRecord(readLlmProviderConfig(p), p)
  return record?.provider === p ? record : null
}

function resolveStoredLlm(parsed) {
  if (!parsed || !parsed.provider) return null
  const provider = resolveProviderId(parsed.provider)
  return resolveStoredLlmForProvider(provider) || resolveLegacyStoredLlm(parsed)
}

function writeStoredConfig(obj) {
  writeJsonObjectFile(paths.configFile, obj)
}

// 写操作只把不存在的文件视为空配置；损坏或不可读时必须保留原文件并报错。
function readJsonObjectForUpdate(file) {
  let raw
  try { raw = fs.readFileSync(file, 'utf-8') }
  catch (error) {
    if (error.code === 'ENOENT') return {}
    throw error
  }
  const parsed = JSON.parse(raw)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Configuration must be a JSON object: ${path.basename(file)}`)
  }
  return parsed
}

function readExistingStoredConfig() {
  return readJsonObjectForUpdate(paths.configFile)
}

function settingText(value, key) {
  // GET responses contain redacted objects such as { configured: true }.
  // Never stringify those into a credential while processing a PATCH.
  if (value !== null && typeof value === 'object') {
    throw new Error(`Invalid value for ${key}: expected a setting value, not a status object`)
  }
  return String(value ?? '').trim()
}

// 顶级字段的"读-浅合并-写"一把梭。所有 setter 都该走它（或 readExistingStoredConfig），
// 把"写时必合并、绝不全量覆盖"变成不可绕过的约束，杜绝再次出现"改一个字段抹掉其它块"。
// 注意：浅合并无法删除键；需要删字段的 setter 仍自行 readExistingStoredConfig + 解构剔除后 writeStoredConfig。
function patchConfig(partial) {
  const merged = { ...readExistingStoredConfig(), ...partial }
  writeStoredConfig(merged)
  return merged
}

function withoutLegacyLlmFields(obj) {
  const {
    apiKey: _apiKey,
    model: _model,
    baseURL: _baseURL,
    apiFormat: _apiFormat,
    reasoningControl: _reasoningControl,
    activatedAt: _activatedAt,
    ...rest
  } = obj || {}
  return rest
}

function persistActiveLlmConfig(record) {
  const existing = readExistingStoredConfig()
  preserveLegacyLlmConfig(existing, { archiveUnknown: true })
  const base = withoutLegacyLlmFields(existing)
  withConfigFileRollback([getLlmConfigFile(record.provider), paths.configFile], () => {
    persistLlmProviderConfig(record)
    writeStoredConfig({
      ...base,
      schemaVersion: CONFIG_SCHEMA_VERSION,
      provider: record.provider,
    })
  })
}

function persistLlmProviderConfig(record) {
  const provider = resolveProviderId(record?.provider)
  const apiFormat = normalizeLLMApiFormat(record?.apiFormat)
  if (provider === 'custom') {
    writeLlmProviderConfig('custom', {
      provider: 'custom',
      apiFormat,
      apiKey: String(record.apiKey || '').trim() || 'none',
      model: String(record.model || '').trim(),
      baseURL: String(record.baseURL || '').trim(),
      reasoningControl: normalizeReasoningControl(record.reasoningControl),
      activatedAt: record.activatedAt || new Date().toISOString(),
    })
    return
  }

  const pConfig = PROVIDER_CONFIG[provider]
  if (!pConfig) throw new Error(`Unsupported provider: "${provider}"`)
  writeLlmProviderConfig(provider, {
    provider,
    apiFormat,
    apiKey: String(record.apiKey || '').trim(),
    model: normalizeModel(record.model, provider),
    baseURL: undefined,
    activatedAt: record.activatedAt || new Date().toISOString(),
  })
}

function backupLlmMigrationFile(file) {
  const original = fs.readFileSync(file)
  const backup = `${file}.migration-backup-${crypto.randomUUID()}`
  fs.writeFileSync(backup, original, { flag: 'wx', mode: 0o600 })
  if (!fs.readFileSync(backup).equals(original)) {
    throw new Error('Could not verify LLM configuration backup')
  }
}

function preserveLegacyLlmConfig(cfg, { archiveUnknown = false } = {}) {
  const legacy = resolveLegacyStoredLlm(cfg)
  if (!legacy) {
    if (archiveUnknown && ['apiKey', 'model', 'baseURL', 'apiFormat', 'activatedAt']
      .some(key => Object.prototype.hasOwnProperty.call(cfg, key))) {
      // A later provider switch must not erase credentials this version cannot
      // interpret. Keep the original file, including its provider identity.
      backupLlmMigrationFile(paths.configFile)
    }
    return false
  }
  if (!resolveStoredLlmForProvider(legacy.provider)) {
    const target = getLlmConfigFile(legacy.provider)
    if (fs.existsSync(target)) backupLlmMigrationFile(target)
    persistLlmProviderConfig({ ...legacy, activatedAt: cfg.activatedAt })
    if (!resolveStoredLlmForProvider(legacy.provider)) {
      throw new Error(`Could not preserve legacy ${legacy.provider} configuration`)
    }
  }
  return true
}

const VOICE_PROVIDER_ALIASES = {
  macos: 'local',
  'macos-local': 'local',
  'local-macos': 'local',
  mac: 'local',
  native: 'local',
  cloud: 'aliyun',
  dashscope: 'aliyun',
  bailian: 'aliyun',
  paraformer: 'aliyun',
  volcano: 'volcengine',
  volc: 'volcengine',
  doubao: 'volcengine',
  bytedance: 'volcengine',
  iflytek: 'xunfei',
}
const VOICE_PROVIDERS = new Set(['local', 'aliyun', 'volcengine', 'tencent', 'xunfei'])
const VOICE_PROVIDER_KEYS = {
  local: ['lang', 'macosRecognitionMode'],
  aliyun: ['aliyunApiKey', 'aliyunAsrModel'],
  tencent: ['tencentSecretId', 'tencentSecretKey', 'tencentAppId'],
  xunfei: ['xunfeiAppId', 'xunfeiApiKey', 'xunfeiApiSecret'],
  volcengine: ['volcAsrApiKey', 'volcAsrAppKey', 'volcAsrAccessKey', 'volcAsrResourceId'],
}
const VOICE_CONFIG_KEYS = [
  'voiceProvider',
  ...Object.values(VOICE_PROVIDER_KEYS).flat(),
]
const VOICE_KEY_PROVIDER = new Map(
  Object.entries(VOICE_PROVIDER_KEYS).flatMap(([provider, keys]) => keys.map((key) => [key, provider]))
)

export function normalizeVoiceProvider(provider, fallback = 'aliyun') {
  const raw = String(provider || '').trim().toLowerCase()
  const normalized = VOICE_PROVIDER_ALIASES[raw] || raw
  return VOICE_PROVIDERS.has(normalized) ? normalized : fallback
}

function getVoiceActiveFile() {
  return path.join(paths.voiceConfigDir, 'active.json')
}

function getVoiceProviderConfigFile(provider) {
  const p = normalizeVoiceProvider(provider, null)
  if (!p) return null
  return path.join(paths.voiceConfigDir, `${p}.json`)
}

function readJsonObjectFile(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf-8'))
    return (parsed && typeof parsed === 'object') ? parsed : null
  } catch {
    return null
  }
}

function writeJsonObjectFile(file, record) {
  writeConfigFile(file, JSON.stringify(record, null, 2))
}

function writeConfigFile(file, contents) {
  const tmp = `${file}.${crypto.randomUUID()}.tmp`
  fs.mkdirSync(path.dirname(file), { recursive: true })
  try {
    fs.writeFileSync(tmp, contents, { encoding: 'utf-8', mode: 0o600, flag: 'wx' })
    fs.renameSync(tmp, file)
  } finally {
    fs.rmSync(tmp, { force: true })
  }
}

// Several settings span a provider file and an active pointer. If a synchronous
// save fails, restore any files already changed before reporting the failure.
function withConfigFileRollback(files, save) {
  const before = [...new Set(files)].map(file => {
    try { return { file, contents: fs.readFileSync(file) } }
    catch (error) {
      if (error.code === 'ENOENT') return { file, contents: null }
      throw error
    }
  })
  try { return save() }
  catch (error) {
    const rollbackErrors = []
    for (const { file, contents } of before.reverse()) {
      try {
        if (contents === null) {
          fs.rmSync(file, { force: true })
        } else {
          let current = null
          try { current = fs.readFileSync(file) }
          catch (readError) { if (readError.code !== 'ENOENT') throw readError }
          if (!current?.equals(contents)) writeConfigFile(file, contents)
        }
      } catch (rollbackError) { rollbackErrors.push(rollbackError) }
    }
    if (rollbackErrors.length) {
      throw new AggregateError([error, ...rollbackErrors], `${error.message}; configuration rollback failed`)
    }
    throw error
  }
}

function readVoiceProviderConfig(provider) {
  const file = getVoiceProviderConfigFile(provider)
  if (!file) return {}
  const parsed = readJsonObjectFile(file)
  return parsed || {}
}

function writeVoiceProviderConfig(provider, record) {
  const p = normalizeVoiceProvider(provider, null)
  const file = getVoiceProviderConfigFile(p)
  if (!p || !file) throw new Error(`Unsupported voice provider: "${provider}"`)
  writeJsonObjectFile(file, {
    ...record,
    provider: p,
    updatedAt: new Date().toISOString(),
  })
}

function writeActiveVoiceProvider(provider) {
  const p = normalizeVoiceProvider(provider, 'aliyun')
  writeJsonObjectFile(getVoiceActiveFile(), {
    provider: p,
    updatedAt: new Date().toISOString(),
  })
  return p
}

function readLegacyVoiceBlock(cfg = readParsedConfig()) {
  return (cfg?.voice && typeof cfg.voice === 'object') ? cfg.voice : {}
}

function readActiveVoiceProvider(fallback = 'aliyun') {
  const active = readJsonObjectFile(getVoiceActiveFile())
  if (active?.provider) return normalizeVoiceProvider(active.provider, fallback)
  const legacy = readLegacyVoiceBlock()
  return normalizeVoiceProvider(legacy.voiceProvider || legacy.provider || fallback, fallback)
}

function stripLegacyVoiceBlock(cfg) {
  const { voice: _voice, ...rest } = cfg || {}
  return rest
}

function persistLegacyVoiceBlock(legacy) {
  if (!legacy || typeof legacy !== 'object') return
  const activeProvider = writeActiveVoiceProvider(legacy.voiceProvider || legacy.provider || 'aliyun')
  const buckets = new Map()
  for (const [key, value] of Object.entries(legacy)) {
    if (key === 'voiceProvider' || key === 'provider') continue
    if (!VOICE_CONFIG_KEYS.includes(key)) continue
    const trimmed = String(value || '').trim()
    if (!trimmed) continue
    const provider = VOICE_KEY_PROVIDER.get(key) || activeProvider
    const bucket = buckets.get(provider) || { ...readVoiceProviderConfig(provider), provider }
    bucket[key] = trimmed
    buckets.set(provider, bucket)
  }
  if (!buckets.has(activeProvider)) {
    buckets.set(activeProvider, { ...readVoiceProviderConfig(activeProvider), provider: activeProvider })
  }
  for (const [provider, record] of buckets) {
    writeVoiceProviderConfig(provider, record)
  }
}

function migrateLegacyVoiceConfig(cfg) {
  const legacy = readLegacyVoiceBlock(cfg)
  if (Object.keys(legacy).length) persistLegacyVoiceBlock(legacy)
  return stripLegacyVoiceBlock(cfg)
}

function shouldAllowEnvFallback() {
  return !process.versions?.electron
}

function loadFromEnv() {
  const deepseekKey = process.env['DEEPSEEK_API_KEY']
  if (deepseekKey) {
    return {
      provider: DEEPSEEK_PROVIDER,
      apiKey: deepseekKey,
      model: normalizeModel(process.env.DEEPSEEK_MODEL, DEEPSEEK_PROVIDER),
    }
  }
  const minimaxKey = process.env['MINIMAX_API_KEY']
  if (minimaxKey) {
    return {
      provider: MINIMAX_PROVIDER,
      apiKey: minimaxKey,
      model: normalizeModel(process.env.MINIMAX_MODEL, MINIMAX_PROVIDER),
    }
  }
  for (const [provider, pConfig] of Object.entries(PROVIDER_CONFIG)) {
    if (provider === DEEPSEEK_PROVIDER || provider === MINIMAX_PROVIDER) continue
    const key = process.env[pConfig.envVar]
    if (key) {
      return {
        provider,
        apiKey: key,
        model: normalizeModel(process.env[`${pConfig.envVar.replace(/_API_KEY$/, '')}_MODEL`], provider),
      }
    }
  }
  return null
}

function applyConfig(provider, apiKey, model, customBaseURL, apiFormat = DEFAULT_LLM_API_FORMAT, reasoningControl = 'omit') {
  config.apiFormat = normalizeLLMApiFormat(apiFormat)
  config.reasoningControl = provider === 'custom' ? normalizeReasoningControl(reasoningControl) : 'omit'
  if (provider === 'custom') {
    config.provider = 'custom'
    config.model = String(model || '').trim()
    config.apiKey = apiKey || 'none'
    config.baseURL = String(customBaseURL || '').trim()
    config.needsActivation = false
    return
  }
  const pConfig = PROVIDER_CONFIG[provider]
  config.provider = provider
  config.model = normalizeModel(model, provider)
  config.apiKey = apiKey
  config.baseURL = pConfig.baseURL
  config.needsActivation = false
}

// ── config.json schema 版本与迁移 ──
// 仿 db.js 的迁移规范：config.json 带一个 schemaVersion 字段，启动时按版本号顺序跑迁移、
// 跑完写回新版本号。把历史上零散、惰性触发的"一次性迁移"（如 seedance 拆分）收编到这里，
// 让升级路径确定、可测、可追溯，而不是散落在各 getter 里。
// 加新迁移：CONFIG_SCHEMA_VERSION 加 1，并在 CONFIG_MIGRATIONS 里补上对应版本号的函数。
const CONFIG_SCHEMA_VERSION = 4

// 每个迁移把传入的 config 对象升一级，返回新对象。允许带幂等副作用（如写独立文件）。
const CONFIG_MIGRATIONS = {
  // v0 → v1：把旧版塞在 config.json 里的 seedance 块拆到独立的 seedance.json，
  // 并从主配置移除该字段。等价于 migrateLegacySeedance，收编为正式、确定性的启动迁移。
  1(cfg) {
    const legacy = cfg?.seedance
    if (legacy && typeof legacy === 'object' && !fs.existsSync(paths.seedanceConfigFile)) {
      // 失败则抛出 → runConfigMigrations 中止且不写回版本号，下次启动重试（原子语义）。
      // 已存在 seedance.json 时跳过写入即可（幂等），剥离字段照常进行。
      writeSeedanceFile(legacy)
    }
    const { seedance: _drop, ...rest } = cfg
    return rest
  },
  // v1 → v2：LLM 凭据按 provider 拆到 userData/llm/<provider>.json。
  // config.json 只保留当前 provider 指针和 temperature/security/voice 等通用块。
  2(cfg) {
    // Unknown legacy fields stay recoverable; damaged destinations are backed
    // up and repaired before the main file can lose its only usable copy.
    if (!preserveLegacyLlmConfig(cfg)) return cfg
    return withoutLegacyLlmFields(cfg)
  },
  // v2 → v3：ASR 语音识别凭据按厂商拆到 userData/voice/<provider>.json，
  // config.json 不再承载云端 ASR 密钥，只保留其它通用配置。
  3(cfg) {
    return migrateLegacyVoiceConfig(cfg)
  },
  // v3 → v4：上下文窗口从“普通对话 / Tick 各一个消息上限”改成
  // “聊天消息 / 工具调用各一个上限”。两个入口共享同一组预算，工具上限
  // 必须严格小于聊天消息上限，避免双滑块重叠，也让两类 token 可独立控制。
  4(cfg) {
    const legacy = (cfg?.contextWindow && typeof cfg.contextWindow === 'object')
      ? cfg.contextWindow
      : {}
    const legacyChatLimit = Number(legacy.chatMessageLimit ?? legacy.conversationMessageLimit)
    const chatMessageLimit = Number.isInteger(legacyChatLimit)
      && legacyChatLimit >= CONTEXT_MESSAGE_LIMIT_MIN
      && legacyChatLimit <= CONTEXT_MESSAGE_LIMIT_MAX
      ? legacyChatLimit
      : DEFAULT_CONTEXT_MESSAGE_LIMIT
    const savedToolLimit = Number(legacy.toolCallLimit)
    const toolCallLimit = Number.isInteger(savedToolLimit)
      && savedToolLimit >= CONTEXT_TOOL_LIMIT_MIN
      && savedToolLimit < chatMessageLimit
      ? savedToolLimit
      : Math.min(DEFAULT_CONTEXT_TOOL_LIMIT, chatMessageLimit - 1)
    return {
      ...cfg,
      contextWindow: { chatMessageLimit, toolCallLimit },
    }
  },
}

// 启动时执行一次。文件缺失/损坏则跳过（无可迁移）；任一迁移抛错则中止且不写回，
// 保留原文件，下次启动重试——宁可不迁，不可写坏。
function runConfigMigrations() {
  const parsed = readParsedConfig()
  if (!parsed) return
  const from = Number.isInteger(parsed.schemaVersion) ? parsed.schemaVersion : 0
  if (from >= CONFIG_SCHEMA_VERSION) return
  let cfg = parsed
  for (let v = from + 1; v <= CONFIG_SCHEMA_VERSION; v++) {
    const fn = CONFIG_MIGRATIONS[v]
    if (!fn) continue
    try { cfg = fn(cfg) || cfg }
    catch (e) { console.warn(`[config] schema 迁移 v${v} 失败，已中止并保留原文件:`, e.message); return }
  }
  cfg.schemaVersion = CONFIG_SCHEMA_VERSION
  try {
    writeStoredConfig(cfg)
    console.log(`[config] config.json schema 已从 v${from} 迁移到 v${CONFIG_SCHEMA_VERSION}`)
  } catch (e) {
    console.warn('[config] 写回迁移后的 config.json 失败:', e.message)
  }
}

export const config = {
  tickInterval: 20 * 60 * 1000, // default idle heartbeat: 20 minutes
  heartbeat: {
    enabled: true,
    defaultIntervalMinutes: 20,
    updatedAt: null,
  },
  // Person Agent Phase 3: when enabled, send_message targets outside the
  // current conversation must be turned into drafts and explicitly confirmed.
  // Phase 4: autoSend stays off until the user explicitly enables it.
  personAgent: {
    enabled: true,
    autoSend: {
      enabled: false,
      updatedAt: null,
    },
  },
  provider: null,
  apiFormat: DEFAULT_LLM_API_FORMAT,
  reasoningControl: 'omit',
  model: null,
  apiKey: null,
  baseURL: null,
  needsActivation: true,
  temperature: 0.5,
  // reasoning 强度开关：true=high，false=provider 支持的最低强度
  // （DeepSeek 为 low，OpenAI 为 none）。默认低强度——只有用户显式开启才使用 high。
  // 不是 runtime 按难度替模型决定开关 reasoning（那条路 index.js 已注释外掉）。
  thinking: false,
  contextWindow: {
    chatMessageLimit: DEFAULT_CONTEXT_MESSAGE_LIMIT,
    toolCallLimit: DEFAULT_CONTEXT_TOOL_LIMIT,
  },
  security: {
    fileSandbox: false,
    execSandbox: false,
    browserPrivateNetwork: true,
    blockedTools: [],
    updatedAt: null,
  },
  network: {
    allowLanAccess: false,
    accessToken: '',
    updatedAt: null,
  },
}

// 迁移必须在下面读取/加载 config.json 之前跑完，确保后续逻辑看到的是已升级的结构。
runConfigMigrations()

// 加载顺序刻意分块容错：先无条件吃下 temperature / security 等"兄弟字段"，
// 再单独判断 LLM 块能否激活。这样即便 LLM 块因 provider 改名/缺字段而不可用，
// 也不会连带把沙盒开关、温度等其它配置一起重置——升级后最常见的"配置全没了"根因。
const parsedConfig = readParsedConfig()
if (parsedConfig) {
  if (typeof parsedConfig.temperature === 'number' && parsedConfig.temperature >= 0 && parsedConfig.temperature <= 2) {
    config.temperature = parsedConfig.temperature
  }
  // 缺字段（旧版升级 / 未开启过）按默认 false 处理 —— 无需 schema 迁移。
  if (typeof parsedConfig.thinking === 'boolean') {
    config.thinking = parsedConfig.thinking
  }
  if (parsedConfig.contextWindow && typeof parsedConfig.contextWindow === 'object') {
    const chatMessageLimit = Number(parsedConfig.contextWindow.chatMessageLimit)
    const toolCallLimit = Number(parsedConfig.contextWindow.toolCallLimit)
    if (Number.isInteger(chatMessageLimit)
      && chatMessageLimit >= CONTEXT_MESSAGE_LIMIT_MIN
      && chatMessageLimit <= CONTEXT_MESSAGE_LIMIT_MAX
      && Number.isInteger(toolCallLimit)
      && toolCallLimit >= CONTEXT_TOOL_LIMIT_MIN
      && toolCallLimit < chatMessageLimit) {
      config.contextWindow.chatMessageLimit = chatMessageLimit
      config.contextWindow.toolCallLimit = toolCallLimit
    }
  }
  if (parsedConfig.heartbeat && typeof parsedConfig.heartbeat === 'object') {
    const heartbeat = parsedConfig.heartbeat
    if (typeof heartbeat.enabled === 'boolean') config.heartbeat.enabled = heartbeat.enabled
    const intervalMinutes = Number(heartbeat.defaultIntervalMinutes)
    if (Number.isFinite(intervalMinutes) && intervalMinutes >= 1 && intervalMinutes <= 1440) {
      config.heartbeat.defaultIntervalMinutes = Math.round(intervalMinutes)
      config.tickInterval = config.heartbeat.defaultIntervalMinutes * 60 * 1000
    }
    if (typeof heartbeat.updatedAt === 'string') config.heartbeat.updatedAt = heartbeat.updatedAt
  }
  if (parsedConfig.personAgent && typeof parsedConfig.personAgent === 'object') {
    if (typeof parsedConfig.personAgent.enabled === 'boolean') {
      config.personAgent.enabled = parsedConfig.personAgent.enabled
    }
    const autoSend = parsedConfig.personAgent.autoSend
    if (autoSend && typeof autoSend === 'object') {
      if (typeof autoSend.enabled === 'boolean') config.personAgent.autoSend.enabled = autoSend.enabled
      if (typeof autoSend.updatedAt === 'string') config.personAgent.autoSend.updatedAt = autoSend.updatedAt
    }
  }
  if (parsedConfig.security && typeof parsedConfig.security === 'object') {
    const s = parsedConfig.security
    if (typeof s.fileSandbox === 'boolean') config.security.fileSandbox = s.fileSandbox
    if (typeof s.execSandbox === 'boolean') config.security.execSandbox = s.execSandbox
    if (typeof s.browserPrivateNetwork === 'boolean') config.security.browserPrivateNetwork = s.browserPrivateNetwork
    if (Array.isArray(s.blockedTools)) config.security.blockedTools = normalizeBlockedTools(s.blockedTools)
    if (typeof s.updatedAt === 'string') config.security.updatedAt = s.updatedAt
  }
  if (parsedConfig.network && typeof parsedConfig.network === 'object') {
    const n = parsedConfig.network
    if (typeof n.allowLanAccess === 'boolean') config.network.allowLanAccess = n.allowLanAccess
    if (typeof n.accessToken === 'string') config.network.accessToken = n.accessToken.trim()
    if (typeof n.updatedAt === 'string') config.network.updatedAt = n.updatedAt
  }
}

const storedLlm = resolveStoredLlm(parsedConfig)
if (storedLlm) {
  applyConfig(storedLlm.provider, storedLlm.apiKey, storedLlm.model, storedLlm.baseURL, storedLlm.apiFormat, storedLlm.reasoningControl)
  if (storedLlm.provider !== 'custom' && storedLlm.model) {
    const normalized = normalizeModel(storedLlm.model, storedLlm.provider)
    if (normalized !== storedLlm.model) {
      console.warn(`[config] 已存模型 "${storedLlm.model}" 不在 ${storedLlm.provider} 当前列表，已回退到默认 "${normalized}"`)
    }
  }
} else if (shouldAllowEnvFallback()) {
  const fromEnv = loadFromEnv()
  if (fromEnv) applyConfig(fromEnv.provider, fromEnv.apiKey, fromEnv.model)
}

// At startup, copy social credentials from the config file into process.env so connectors can read them
;(function loadSocialEnv() {
  try {
    const raw = fs.readFileSync(paths.configFile, 'utf-8')
    const social = JSON.parse(raw)?.social || {}
    for (const [key, val] of Object.entries(social)) {
      if (typeof val === 'string' && val && globalThis.process?.env) {
        globalThis.process.env[key] = val
      }
    }
  } catch {}
})()

export async function prepareActivation({ provider = AUTO_PROVIDER, apiKey, model, baseURL, apiFormat, reasoningControl }) {
  if (reasoningControl !== undefined) normalizeReasoningControl(reasoningControl)
  const p = String(provider || AUTO_PROVIDER).toLowerCase()
  const format = normalizeLLMApiFormat(apiFormat === undefined
    ? resolveStoredLlmForProvider(p)?.apiFormat
    : apiFormat)

  if (p === 'custom') {
    const normalizedBaseURL = String(baseURL || '').trim()
    if (!normalizedBaseURL) throw new Error('Custom endpoint requires a Base URL')
    const normalizedModel = String(model || '').trim()
    if (!normalizedModel) throw new Error('Custom endpoint requires a model name')
    const normalizedKey = String(apiKey || '').trim() || 'none'
    const control = resolveCustomReasoningControl(
      reasoningControl, resolveStoredLlmForProvider('custom'), normalizedBaseURL, normalizedModel,
    )

    const { default: OpenAI } = await import('openai')
    const client = new OpenAI({ apiKey: normalizedKey, baseURL: normalizedBaseURL, timeout: PROBE_TIMEOUT_MS })
    try {
      await withTimeout(
        format === 'responses'
          ? client.responses.create(buildPingParams('custom', normalizedModel, format, control))
          : client.chat.completions.create(buildPingParams('custom', normalizedModel, format)),
        PROBE_TIMEOUT_MS,
        'custom',
      )
    } catch (err) {
      const message = err?.message || String(err)
      throw new Error(`Custom endpoint connection failed: ${message}`)
    }

    return {
      provider: 'custom',
      apiFormat: format,
      apiKey: normalizedKey,
      model: normalizedModel,
      baseURL: normalizedBaseURL,
      reasoningControl: control,
      models: [{ id: normalizedModel, label: normalizedModel, deprecated: false }],
    }
  }

  const pConfig = PROVIDER_CONFIG[p]
  if (p !== AUTO_PROVIDER && !pConfig) {
    throw new Error(`Unsupported provider: "${p}". Available: ${Object.keys(PROVIDER_CONFIG).join(', ')}`)
  }

  const normalizedKey = String(apiKey || '').trim()
  const normalizedModel = normalizeModel(model, p)
  if (normalizedKey.length < 8) {
    throw new Error(`${p} key is invalid`)
  }

  const { default: OpenAI } = await import('openai')
  if (p === AUTO_PROVIDER) {
    const detected = await detectProvider(OpenAI, normalizedKey, model, format)
    return {
      provider: detected.provider,
      apiFormat: detected.apiFormat,
      apiKey: normalizedKey,
      model: detected.model,
      baseURL: undefined,
      models: withCurrentModel(detected.pConfig.models, detected.model),
    }
  }

  let detected
  try {
    detected = await probeProvider(OpenAI, p, normalizedKey, normalizedModel, format)
  } catch (err) {
    const message = err?.message || String(err)
    if (/401|unauthoriz|invalid.*api.*key|authentication/i.test(message)) {
      throw new Error(`${p} key validation failed — please check that the key is correct`)
    }
    throw new Error(`${p} validation failed: ${message}`)
  }

  return {
    provider: p,
    apiFormat: detected.apiFormat,
    apiKey: normalizedKey,
    model: detected.model,
    baseURL: undefined,
    models: withCurrentModel(pConfig.models, detected.model),
  }
}

export function commitPreparedActivation(prepared) {
  const p = String(prepared?.provider || '').toLowerCase()
  const apiFormat = normalizeLLMApiFormat(prepared?.apiFormat)
  const reasoningControl = normalizeReasoningControl(prepared?.reasoningControl)

  if (p === 'custom') {
    const normalizedBaseURL = String(prepared.baseURL || '').trim()
    const normalizedModel = String(prepared.model || '').trim()
    const normalizedKey = String(prepared.apiKey || '').trim() || 'none'
    if (!normalizedBaseURL) throw new Error('Custom endpoint requires a Base URL')
    if (!normalizedModel) throw new Error('Custom endpoint requires a model name')

    persistActiveLlmConfig({
      provider: 'custom',
      apiFormat,
      apiKey: normalizedKey,
      model: normalizedModel,
      baseURL: normalizedBaseURL,
      reasoningControl,
      activatedAt: new Date().toISOString(),
    })
    applyConfig('custom', normalizedKey, normalizedModel, normalizedBaseURL, apiFormat, reasoningControl)
    return {
      provider: 'custom',
      apiFormat,
      baseURL: normalizedBaseURL,
      reasoningControl,
      model: normalizedModel,
      models: [{ id: normalizedModel, label: normalizedModel, deprecated: false }],
    }
  }

  const pConfig = PROVIDER_CONFIG[p]
  if (!pConfig) {
    throw new Error(`Unsupported provider: "${p}". Available: ${Object.keys(PROVIDER_CONFIG).join(', ')}`)
  }

  const normalizedKey = String(prepared.apiKey || '').trim()
  const normalizedModel = normalizeModel(prepared.model, p)
  if (normalizedKey.length < 8) {
    throw new Error(`${p} key is invalid`)
  }

  persistActiveLlmConfig({
    provider: p,
    apiFormat,
    apiKey: normalizedKey,
    model: normalizedModel,
    activatedAt: new Date().toISOString(),
  })
  applyConfig(p, normalizedKey, normalizedModel, undefined, apiFormat)

  return {
    provider: p,
    apiFormat,
    model: normalizedModel,
    models: withCurrentModel(pConfig.models, normalizedModel),
  }
}

export async function activate({ provider = AUTO_PROVIDER, apiKey, model, baseURL, apiFormat, reasoningControl }) {
  const prepared = await prepareActivation({ provider, apiKey, model, baseURL, apiFormat, reasoningControl })
  return commitPreparedActivation(prepared)
}

export function getActivationStatus() {
  const pConfig = config.provider && config.provider !== 'custom' ? PROVIDER_CONFIG[config.provider] : null
  const customModels = config.model ? [{ id: config.model, label: config.model, deprecated: false }] : DEEPSEEK_MODELS
  return {
    activated: !config.needsActivation,
    apiFormat: config.apiFormat,
    reasoningControl: config.reasoningControl,
    provider: config.provider,
    model: config.model,
    baseURL: config.provider === 'custom' ? config.baseURL : undefined,
    models: pConfig ? withCurrentModel(pConfig.models, config.model) : customModels,
    defaultModel: pConfig ? pConfig.defaultModel : (config.model || DEFAULT_DEEPSEEK_MODEL),
  }
}

export function getProviderSummaries() {
  const result = Object.fromEntries(Object.entries(PROVIDER_CONFIG).map(([name, pConfig]) => [
    name,
    (() => {
      const stored = resolveStoredLlmForProvider(name)
      return {
      label: pConfig.label || name,
      apiFormat: stored?.apiFormat || DEFAULT_LLM_API_FORMAT,
      models: withCurrentModel(pConfig.models, stored?.model),
      defaultModel: pConfig.defaultModel,
      modelCatalogSupported: pConfig.modelCatalogSupported !== false,
      configured: !!stored,
      apiKey: stored?.apiKey || '',
      model: stored?.model ? normalizeModel(stored.model, name) : pConfig.defaultModel,
    }
    })(),
  ]))
  const custom = resolveStoredLlmForProvider('custom')
  result.custom = {
    label: 'Custom Endpoint',
    apiFormat: custom?.apiFormat || DEFAULT_LLM_API_FORMAT,
    reasoningControl: custom?.reasoningControl || 'omit',
    models: [],
    defaultModel: '',
    configured: !!custom,
    apiKey: custom?.apiKey || '',
    model: custom?.model || '',
    baseURL: custom?.baseURL || '',
  }
  return result
}

export async function getProviderModels({ provider, apiKey, baseURL, forceRefresh = false } = {}) {
  const p = String(provider || '').trim().toLowerCase()
  if (!p || p === AUTO_PROVIDER) throw new Error('Choose a provider before loading its models')

  if (p === 'custom') {
    const stored = resolveStoredLlmForProvider('custom')
    const resolvedBaseURL = String(baseURL || stored?.baseURL || '').trim()
    const resolvedKey = String(apiKey || stored?.apiKey || 'none').trim()
    const currentModel = String(stored?.model || (config.provider === 'custom' ? config.model : '') || '').trim()
    if (!resolvedBaseURL) throw new Error('Custom endpoint requires a Base URL')
    return resolveModelCatalog({
      provider: p,
      baseURL: resolvedBaseURL,
      apiKey: resolvedKey,
      fallbackModels: currentModel
        ? [{ id: currentModel, label: currentModel, deprecated: false }]
        : [],
      currentModel,
      forceRefresh,
    })
  }

  const pConfig = PROVIDER_CONFIG[p]
  if (!pConfig) throw new Error(`Unsupported provider: "${p}"`)
  const stored = resolveStoredLlmForProvider(p)
  const resolvedKey = String(apiKey || stored?.apiKey || (config.provider === p ? config.apiKey : '') || '').trim()
  const currentModel = normalizeModel(stored?.model || (config.provider === p ? config.model : ''), p)
  if (pConfig.modelCatalogSupported === false) {
    return {
      models: withCurrentModel(pConfig.models, currentModel),
      source: 'unsupported',
      fetchedAt: null,
      warning: '',
    }
  }
  if (!resolvedKey) {
    return {
      models: withCurrentModel(pConfig.models, currentModel),
      source: 'requires-key',
      fetchedAt: null,
      warning: '',
    }
  }
  return resolveModelCatalog({
    provider: p,
    baseURL: pConfig.baseURL,
    modelsURL: pConfig.modelsURL,
    apiKey: resolvedKey,
    authType: pConfig.modelsAuth,
    modelFilter: pConfig.modelFilter,
    fallbackModels: pConfig.models,
    currentModel,
    forceRefresh,
  })
}

export function deactivate() {
  const existing = readExistingStoredConfig()
  preserveLegacyLlmConfig(existing, { archiveUnknown: true })
  writeStoredConfig({ ...withoutLegacyLlmFields(existing), provider: null })
  config.provider = null
  config.apiFormat = DEFAULT_LLM_API_FORMAT
  config.reasoningControl = 'omit'
  config.model = null
  config.apiKey = null
  config.baseURL = null
  config.needsActivation = true
}

export function switchModel(model) {
  if (!config.apiKey) throw new Error('Not activated — cannot switch model')
  if (config.provider === 'custom') {
    const trimmed = String(model || '').trim()
    if (!trimmed) throw new Error('Model name cannot be empty')
    const reasoningControl = trimmed === config.model ? config.reasoningControl : 'omit'
    persistLlmProviderConfig({
      provider: 'custom',
      apiFormat: config.apiFormat,
      apiKey: config.apiKey,
      model: trimmed,
      baseURL: config.baseURL,
      reasoningControl,
      activatedAt: readLlmProviderConfig('custom')?.activatedAt,
    })
    config.model = trimmed
    config.reasoningControl = reasoningControl
    return { provider: 'custom', model: trimmed, apiFormat: config.apiFormat, baseURL: config.baseURL, reasoningControl }
  }
  const normalized = normalizeModel(model, config.provider)
  persistLlmProviderConfig({
    provider: config.provider,
    apiFormat: config.apiFormat,
    apiKey: config.apiKey,
    model: normalized,
    activatedAt: readLlmProviderConfig(config.provider)?.activatedAt,
  })
  config.model = normalized
  return { provider: config.provider, model: normalized, apiFormat: config.apiFormat }
}

export function switchProviderConfig({ provider, model } = {}) {
  const p = resolveProviderId(provider)
  if (p === AUTO_PROVIDER) throw new Error('Auto-detect requires an API key')
  const stored = resolveStoredLlmForProvider(p)
  if (!stored) {
    throw new Error(`No saved ${p} configuration. Enter the API key once to save it.`)
  }

  if (p === 'custom') {
    const nextModel = String(model || stored.model || '').trim()
    if (!nextModel) throw new Error('Model name cannot be empty')
    const reasoningControl = resolveCustomReasoningControl(undefined, stored, stored.baseURL.trim(), nextModel)
    persistActiveLlmConfig({
      provider: 'custom',
      apiFormat: stored.apiFormat,
      apiKey: stored.apiKey || 'none',
      model: nextModel,
      baseURL: stored.baseURL,
      reasoningControl,
      activatedAt: readLlmProviderConfig('custom')?.activatedAt,
    })
    applyConfig('custom', stored.apiKey || 'none', nextModel, stored.baseURL, stored.apiFormat, reasoningControl)
    return {
      provider: 'custom',
      apiFormat: stored.apiFormat,
      baseURL: stored.baseURL,
      reasoningControl,
      model: nextModel,
      models: [{ id: nextModel, label: nextModel, deprecated: false }],
    }
  }

  const nextModel = normalizeModel(model || stored.model, p)
  persistActiveLlmConfig({
    provider: p,
    apiFormat: stored.apiFormat,
    apiKey: stored.apiKey,
    model: nextModel,
    activatedAt: readLlmProviderConfig(p)?.activatedAt,
  })
  applyConfig(p, stored.apiKey, nextModel, undefined, stored.apiFormat)
  return {
    provider: p,
    apiFormat: stored.apiFormat,
    model: nextModel,
    models: withCurrentModel(PROVIDER_CONFIG[p].models, nextModel),
  }
}

export async function saveLLMSettings({ provider, apiKey, model, baseURL, apiFormat, reasoningControl } = {}) {
  if (apiFormat !== undefined) normalizeLLMApiFormat(apiFormat)
  if (reasoningControl !== undefined) normalizeReasoningControl(reasoningControl)
  const p = String(provider || (apiFormat !== undefined || reasoningControl !== undefined ? config.provider : null) || AUTO_PROVIDER).toLowerCase()
  const trimmedKey = String(apiKey || '').trim()
  const stored = resolveStoredLlmForProvider(p)
  const nextApiFormat = normalizeLLMApiFormat(apiFormat === undefined ? stored?.apiFormat : apiFormat)

  if (p === 'custom') {
    const nextKey = trimmedKey || stored?.apiKey || 'none'
    const nextModel = String(model || stored?.model || '').trim()
    const nextBaseURL = String(baseURL || stored?.baseURL || '').trim()
    const prepared = await prepareActivation({
      provider: 'custom',
      apiKey: nextKey,
      model: nextModel,
      baseURL: nextBaseURL,
      apiFormat: nextApiFormat,
      reasoningControl,
    })
    return commitPreparedActivation(prepared)
  }

  const formatChanged = stored && nextApiFormat !== stored.apiFormat
  if (trimmedKey || p === AUTO_PROVIDER || formatChanged) {
    const nextKey = trimmedKey || stored?.apiKey
    if (!nextKey) throw new Error('API key is required to auto-detect a provider')
    const prepared = await prepareActivation({
      provider: p,
      apiKey: nextKey,
      model: model || stored?.model,
      apiFormat: nextApiFormat,
    })
    return commitPreparedActivation(prepared)
  }

  return switchProviderConfig({ provider: p, model })
}

export function setTemperature(t) {
  const value = Number(t)
  const v = Math.min(2, Math.max(0, Number.isFinite(value) ? value : 0.5))
  patchConfig({ temperature: v })
  config.temperature = v
  return { temperature: v }
}

export function setThinking(enabled) {
  const v = !!enabled
  patchConfig({ thinking: v })
  config.thinking = v
  return { thinking: v }
}

export function getContextWindowConfig() {
  return {
    chatMessageLimit: config.contextWindow.chatMessageLimit,
    toolCallLimit: config.contextWindow.toolCallLimit,
  }
}

export function setContextWindowConfig(updates = {}) {
  const current = getContextWindowConfig()
  const next = {
    chatMessageLimit: Object.prototype.hasOwnProperty.call(updates, 'chatMessageLimit')
      ? Number(updates.chatMessageLimit)
      : current.chatMessageLimit,
    toolCallLimit: Object.prototype.hasOwnProperty.call(updates, 'toolCallLimit')
      ? Number(updates.toolCallLimit)
      : current.toolCallLimit,
  }
  if (!Number.isInteger(next.chatMessageLimit)) throw new Error('聊天消息条数必须是整数')
  if (next.chatMessageLimit < CONTEXT_MESSAGE_LIMIT_MIN || next.chatMessageLimit > CONTEXT_MESSAGE_LIMIT_MAX) {
    throw new Error(`聊天消息条数必须在 ${CONTEXT_MESSAGE_LIMIT_MIN} 到 ${CONTEXT_MESSAGE_LIMIT_MAX} 之间`)
  }
  if (!Number.isInteger(next.toolCallLimit)) throw new Error('工具调用条数必须是整数')
  if (next.toolCallLimit < CONTEXT_TOOL_LIMIT_MIN || next.toolCallLimit >= next.chatMessageLimit) {
    throw new Error(`工具调用条数必须在 ${CONTEXT_TOOL_LIMIT_MIN} 到 ${next.chatMessageLimit - 1} 之间`)
  }
  patchConfig({ contextWindow: { ...next } })
  config.contextWindow = next
  return getContextWindowConfig()
}

export function getHeartbeatConfig() {
  return {
    enabled: config.heartbeat.enabled !== false,
    defaultIntervalMinutes: config.heartbeat.defaultIntervalMinutes,
    defaultIntervalMs: config.tickInterval,
    updatedAt: config.heartbeat.updatedAt || null,
  }
}

export function setHeartbeatConfig(updates = {}) {
  const before = getHeartbeatConfig()
  const next = {
    enabled: config.heartbeat.enabled,
    defaultIntervalMinutes: config.heartbeat.defaultIntervalMinutes,
  }

  if (Object.prototype.hasOwnProperty.call(updates, 'enabled')) {
    if (typeof updates.enabled !== 'boolean') throw new Error('心跳开关必须是布尔值')
    next.enabled = updates.enabled
  }

  if (Object.prototype.hasOwnProperty.call(updates, 'defaultIntervalMinutes')) {
    const raw = Number(updates.defaultIntervalMinutes)
    if (!Number.isInteger(raw)) throw new Error('默认心跳间隔必须是整数分钟')
    if (raw < 1 || raw > 1440) throw new Error('默认心跳间隔必须在 1 到 1440 分钟之间')
    next.defaultIntervalMinutes = raw
  }

  const changed = before.enabled !== next.enabled
    || before.defaultIntervalMinutes !== next.defaultIntervalMinutes
  next.updatedAt = changed ? nowTimestamp() : config.heartbeat.updatedAt
  patchConfig({ heartbeat: next })
  config.heartbeat = next
  config.tickInterval = next.defaultIntervalMinutes * 60 * 1000
  return getHeartbeatConfig()
}

export function getPersonAgentAutoSendConfig() {
  return {
    enabled: config.personAgent?.autoSend?.enabled === true,
    updatedAt: config.personAgent?.autoSend?.updatedAt || null,
  }
}

export function setPersonAgentAutoSendConfig(updates = {}) {
  if (typeof updates.enabled !== 'boolean') {
    throw new Error('personAgent autoSend.enabled must be a boolean')
  }
  const before = getPersonAgentAutoSendConfig()
  if (before.enabled === updates.enabled) return before
  const nextAutoSend = {
    enabled: updates.enabled,
    updatedAt: nowTimestamp(),
  }
  const nextPersonAgent = {
    ...(config.personAgent || {}),
    enabled: config.personAgent?.enabled !== false,
    autoSend: nextAutoSend,
  }
  patchConfig({ personAgent: nextPersonAgent })
  config.personAgent = nextPersonAgent
  return getPersonAgentAutoSendConfig()
}

export function getSecurity() {
  return {
    fileSandbox: config.security.fileSandbox,
    execSandbox: config.security.execSandbox,
    browserPrivateNetwork: config.security.browserPrivateNetwork === true,
    blockedTools: [...config.security.blockedTools],
    updatedAt: config.security.updatedAt || null,
  }
}

function normalizeBlockedTools(values = []) {
  return [...new Set(values
    .filter(value => typeof value === 'string')
    .flatMap(value => LEGACY_BLOCKED_TOOL_MIGRATIONS[value] || [value]))]
}

export function setSecurity(updates) {
  const before = getSecurity()
  const next = { ...config.security }
  if (typeof updates.fileSandbox === 'boolean') next.fileSandbox = updates.fileSandbox
  if (typeof updates.execSandbox === 'boolean') next.execSandbox = updates.execSandbox
  if (typeof updates.browserPrivateNetwork === 'boolean') next.browserPrivateNetwork = updates.browserPrivateNetwork
  if (Array.isArray(updates.blockedTools)) {
    next.blockedTools = normalizeBlockedTools(updates.blockedTools)
  }
  const changed = before.fileSandbox !== next.fileSandbox
    || before.execSandbox !== next.execSandbox
    || before.browserPrivateNetwork !== next.browserPrivateNetwork
    || JSON.stringify(before.blockedTools) !== JSON.stringify(next.blockedTools)
  if (changed) next.updatedAt = nowTimestamp()
  const network = typeof updates.allowLanAccess === 'boolean' ? nextNetworkConfig(updates) : null
  patchConfig({ security: next, ...(network ? { network } : {}) })
  config.security = next
  if (network) config.network = network
  return getSecurity()
}

export function getLanAccessToken({ ensure = false } = {}) {
  const envToken = String(globalThis.process?.env?.BAILONGMA_API_TOKEN || '').trim()
  if (envToken) return envToken
  if (config.network.accessToken) return config.network.accessToken
  if (!ensure) return ''

  const next = { ...config.network, accessToken: crypto.randomBytes(32).toString('base64url') }
  patchConfig({ network: next })
  config.network = next
  return config.network.accessToken
}

export function getNetworkConfig() {
  const allowLanAccess = !!config.network.allowLanAccess
    || /^(1|true|yes|on)$/i.test(String(globalThis.process?.env?.BAILONGMA_ALLOW_LAN || '').trim())
  const accessToken = allowLanAccess ? getLanAccessToken({ ensure: true }) : ''
  const port = Number(globalThis.process?.env?.BAILONGMA_PORT) || 3721
  const httpsEnabled = allowLanAccess || Boolean(
    globalThis.process?.env?.BAILONGMA_TLS_PFX
    || (globalThis.process?.env?.BAILONGMA_TLS_CERT && globalThis.process?.env?.BAILONGMA_TLS_KEY)
  )
  const protocol = httpsEnabled ? 'https' : 'http'
  const accessEntries = allowLanAccess
    ? getPrivateLanAddresses().map(address => ({
        address,
        url: `${protocol}://${address}:${port}/#token=${encodeURIComponent(accessToken)}`,
        certificateUrl: `${protocol}://${address}:${port}/bailongma-lan-root-ca.cer`,
      }))
    : []
  return {
    allowLanAccess,
    accessToken,
    httpsEnabled,
    accessEntries,
    preferredAccessUrl: accessEntries[0]?.url || '',
    updatedAt: config.network.updatedAt || null,
  }
}

function nextNetworkConfig(updates) {
  const next = { ...config.network }
  if (typeof updates.allowLanAccess === 'boolean') {
    next.allowLanAccess = updates.allowLanAccess
  }
  if (next.allowLanAccess && !next.accessToken && !getLanAccessToken()) {
    next.accessToken = crypto.randomBytes(32).toString('base64url')
  }
  if (config.network.allowLanAccess !== next.allowLanAccess) next.updatedAt = nowTimestamp()
  return next
}

export function setNetworkConfig(updates) {
  const next = nextNetworkConfig(updates)
  const changed = config.network.allowLanAccess !== next.allowLanAccess
  patchConfig({ network: next })
  config.network = next
  return {
    ...getNetworkConfig(),
    restartRequired: changed,
  }
}

export function getMinimaxKey() {
  try {
    const raw = fs.readFileSync(paths.configFile, 'utf-8')
    const parsed = JSON.parse(raw)
    return typeof parsed?.minimax_api_key === 'string' ? parsed.minimax_api_key : null
  } catch { return null }
}

export function setMinimaxKey(key) {
  const trimmed = String(key || '').trim()
  if (trimmed) {
    patchConfig({ minimax_api_key: trimmed })
  } else {
    const { minimax_api_key: _removed, ...rest } = readExistingStoredConfig()
    writeStoredConfig(rest)
  }
}

// ── Seedance AI 视频生成（火山方舟 Ark）配置 ──
// 存于 config.json 的 seedance 字段：{ apiKey, model, baseURL }
// 中国区默认走 ark.cn-beijing.volces.com；model 是 doubao-* 形态的模型 ID 或推理接入点 ep-xxx，
// 因不同账号开通的版本号不同，做成可配置，给一个合理默认值，错了由调用错误回传引导用户改。
const SEEDANCE_DEFAULT_BASE_URL = 'https://ark.cn-beijing.volces.com/api/v3'
const SEEDANCE_DEFAULT_MODEL = 'doubao-seedance-2-0-260128'

// seedance.json 读写（独立文件，只放 seedance 配置，谁都不会全量覆盖它）
function readSeedanceFile() {
  try { return JSON.parse(fs.readFileSync(paths.seedanceConfigFile, 'utf-8')) || {} }
  catch { return {} }
}
function writeSeedanceFile(obj) {
  writeJsonObjectFile(paths.seedanceConfigFile, obj)
}

// 一次性迁移：旧版把 seedance 存在 config.json 里。若独立文件尚无、而 config.json 里还有，
// 就搬过去并从 config.json 删除该字段，之后只认独立文件。
function migrateLegacySeedance() {
  if (fs.existsSync(paths.seedanceConfigFile)) return
  let mainCfg
  try { mainCfg = JSON.parse(fs.readFileSync(paths.configFile, 'utf-8')) } catch { return }
  const legacy = mainCfg?.seedance
  if (!legacy || typeof legacy !== 'object') return
  try {
    writeSeedanceFile(legacy)
    const { seedance: _removed, ...rest } = mainCfg
    writeStoredConfig(rest)
    console.log('[config] 已把旧的 seedance 配置从 config.json 迁移到 seedance.json')
  } catch (e) {
    console.warn('[config] seedance 迁移失败:', e.message)
  }
}

export function getSeedanceConfig() {
  // 环境变量优先（ARK_API_KEY），方便开发/部署注入
  const envKey = String(process.env.ARK_API_KEY || process.env.SEEDANCE_API_KEY || '').trim()
  migrateLegacySeedance()
  const stored = readSeedanceFile()
  const apiKey = envKey || String(stored.apiKey || '').trim()
  return {
    apiKey,
    model: String(stored.model || '').trim() || SEEDANCE_DEFAULT_MODEL,
    baseURL: String(stored.baseURL || '').trim() || SEEDANCE_DEFAULT_BASE_URL,
    configured: Boolean(apiKey),
  }
}

export function isSeedanceConfigured() {
  return getSeedanceConfig().configured
}

export function setSeedanceConfig({ apiKey, model, baseURL } = {}) {
  migrateLegacySeedance()
  const next = { ...readJsonObjectForUpdate(paths.seedanceConfigFile) }
  if (apiKey !== undefined) next.apiKey = settingText(apiKey, 'apiKey')
  if (model !== undefined) next.model = settingText(model, 'model')
  if (baseURL !== undefined) next.baseURL = settingText(baseURL, 'baseURL')
  // Model/endpoint settings remain useful when the key comes from the environment.
  writeSeedanceFile(next)
  return getSeedanceConfig()
}

// ── Social media platform config ──

const SOCIAL_ENV_KEYS = [
  'DISCORD_BOT_TOKEN',
  'FEISHU_APP_ID', 'FEISHU_APP_SECRET', 'FEISHU_VERIFICATION_TOKEN',
  'WECHAT_OFFICIAL_APP_ID', 'WECHAT_OFFICIAL_APP_SECRET', 'WECHAT_OFFICIAL_TOKEN',
  'WECOM_BOT_KEY', 'WECOM_INCOMING_TOKEN',
]

// ── WeChat ClawBot credentials (written automatically after QR scan, not exposed in SOCIAL_ENV_KEYS) ──

export function getClawbotCredentials() {
  try {
    const stored = JSON.parse(fs.readFileSync(paths.configFile, 'utf-8'))
    const c = stored?.clawbot
    return (c?.accountId && c?.botToken) ? c : null
  } catch { return null }
}

export function setClawbotCredentials({ accountId, botToken, baseUrl }) {
  patchConfig({ clawbot: { accountId, botToken, baseUrl } })
}

export function clearClawbotCredentials() {
  const { clawbot: _, ...rest } = readExistingStoredConfig()
  writeStoredConfig(rest)
}

export function getSocialConfig() {
  let stored = {}
  try { stored = JSON.parse(fs.readFileSync(paths.configFile, 'utf-8'))?.social || {} } catch {}
  const result = {}
  for (const key of SOCIAL_ENV_KEYS) {
    const val = stored[key] || globalThis.process?.env?.[key] || ''
    result[key] = { configured: !!val }
  }
  return result
}

export function setSocialConfig(updates) {
  const existing = readExistingStoredConfig()
  const current = existing.social || {}
  const next = { ...current }
  for (const [key, val] of Object.entries(updates || {})) {
    if (!SOCIAL_ENV_KEYS.includes(key)) continue
    const trimmed = settingText(val, key)
    if (trimmed) {
      next[key] = trimmed
    } else {
      delete next[key]
    }
  }
  writeStoredConfig({ ...existing, social: next })
  // Publish changes only after persistence succeeds, including explicit clears.
  if (globalThis.process?.env) {
    for (const key of Object.keys(updates || {})) {
      if (!SOCIAL_ENV_KEYS.includes(key)) continue
      if (next[key]) globalThis.process.env[key] = next[key]
      else delete globalThis.process.env[key]
    }
  }
}

function isValidAliyunAsrKey(value) {
  return /^sk-[A-Za-z0-9_\-.]{20,}$/.test(String(value || '').trim())
}

const CHAT_PROVIDERS_WITH_AMBIGUOUS_SK_KEYS = new Set([
  DEEPSEEK_PROVIDER,
  MINIMAX_PROVIDER,
  OPENAI_PROVIDER,
  MOONSHOT_PROVIDER,
  ZHIPU_PROVIDER,
  MIMO_PROVIDER,
])

export function getVoiceConfig() {
  const result = { voiceProvider: readActiveVoiceProvider('aliyun') }
  for (const key of VOICE_CONFIG_KEYS) {
    if (key === 'voiceProvider') continue
    const provider = VOICE_KEY_PROVIDER.get(key) || result.voiceProvider
    const stored = readVoiceProviderConfig(provider)
    result[key] = { configured: !!stored[key] }
    if (key === 'aliyunApiKey' && stored[key]) {
      result[key] = {
        configured: isValidAliyunAsrKey(stored[key]),
        invalidFormat: !isValidAliyunAsrKey(stored[key]),
      }
    }
    if (key === 'volcAsrApiKey' && stored[key]) {
      // The desktop settings UI intentionally lets its owner review this value.
      // Keep other voice secrets redacted from the API response.
      result[key] = { configured: true, value: stored[key] }
    }
  }
  return result
}

export function getVoiceRuntimeConfig(providerHint = null) {
  const activeProvider = readActiveVoiceProvider('aliyun')
  // The browser sends its current selection when opening an ASR WebSocket.
  // Honor that explicit selection so a just-changed provider works even while
  // the settings autosave request is still in flight.
  const provider = providerHint
    ? normalizeVoiceProvider(providerHint, activeProvider)
    : activeProvider
  const stored = readVoiceProviderConfig(provider)
  return {
    ...stored,
    voiceProvider: provider,
    provider,
  }
}

export function setVoiceConfig(updates) {
  const existing = readExistingStoredConfig()
  const { voice: legacyVoice, ...baseConfig } = existing
  let activeProvider = readActiveVoiceProvider(legacyVoice?.voiceProvider || legacyVoice?.provider || 'aliyun')
  const requestedProvider = updates?.voiceProvider ?? updates?.provider
  if (requestedProvider !== undefined) {
    activeProvider = normalizeVoiceProvider(requestedProvider, activeProvider)
  }
  const changedProviders = new Map()
  for (const [key, val] of Object.entries(updates)) {
    if (key === 'provider') continue
    if (!VOICE_CONFIG_KEYS.includes(key)) continue
    const trimmed = settingText(val, key)
    if (key === 'voiceProvider') {
      continue
    }
    if (key === 'aliyunApiKey' && trimmed && !isValidAliyunAsrKey(trimmed)) {
      console.warn('[voice-config] Ignoring invalid Aliyun ASR key format; expected DashScope sk-* API key')
      continue
    }
    if (
      key === 'aliyunApiKey' &&
      trimmed &&
      existing.apiKey &&
      trimmed === existing.apiKey &&
      CHAT_PROVIDERS_WITH_AMBIGUOUS_SK_KEYS.has(existing.provider)
    ) {
      console.warn('[voice-config] Ignoring Aliyun ASR key because it matches the active chat provider API key')
      continue
    }
    const provider = VOICE_KEY_PROVIDER.get(key) || activeProvider
    const record = changedProviders.get(provider) || { ...readJsonObjectForUpdate(getVoiceProviderConfigFile(provider)), provider }
    if (trimmed) record[key] = trimmed
    else delete record[key]
    changedProviders.set(provider, record)
  }
  withConfigFileRollback([
    paths.configFile,
    getVoiceActiveFile(),
    ...[...changedProviders.keys()].map(getVoiceProviderConfigFile),
  ], () => {
    for (const [provider, record] of changedProviders) {
      writeVoiceProviderConfig(provider, record)
    }
    writeActiveVoiceProvider(activeProvider)
    writeStoredConfig({
      ...baseConfig,
      schemaVersion: CONFIG_SCHEMA_VERSION,
    })
  })
}

// TTS config
const TTS_CONFIG_KEYS = [
  'ttsProvider', 'ttsVoiceId',
  'minimaxKey',
  'doubaoKey', 'doubaoResourceId', 'doubaoSpeechRate',
  'openaiTtsKey', 'openaiTtsBaseURL',
  'elevenLabsKey',
  'volcanoAppId', 'volcanoToken',
]

export function getTTSConfig() {
  let stored = {}
  try { stored = JSON.parse(fs.readFileSync(paths.configFile, 'utf-8'))?.tts || {} } catch {}
  return {
    ttsProvider:     stored.ttsProvider  || DEFAULT_TTS_PROVIDER,
    ttsVoiceId:      stored.ttsVoiceId   || DEFAULT_DOUBAO_VOICE_ID,
    minimaxKey:      { configured: !!(stored.minimaxKey || process.env.MINIMAX_API_KEY || getMinimaxKey()) },
    doubaoKey:       { configured: !!(stored.doubaoKey), value: stored.doubaoKey || '' },
    doubaoResourceId: stored.doubaoResourceId || '',
    doubaoSpeechRate: normalizeDoubaoSpeechRate(stored.doubaoSpeechRate),
    openaiTtsBaseURL: stored.openaiTtsBaseURL || '',
    openaiTtsKey:    { configured: !!(stored.openaiTtsKey) },
    elevenLabsKey:   { configured: !!(stored.elevenLabsKey) },
    volcanoAppId:    { configured: !!(stored.volcanoAppId), value: stored.volcanoAppId || '' },
    volcanoToken:    { configured: !!(stored.volcanoToken) },
  }
}

// Read plaintext TTS credentials (backend use only — not exposed to frontend)
export function getTTSCredentials() {
  let stored = {}
  try { stored = JSON.parse(fs.readFileSync(paths.configFile, 'utf-8'))?.tts || {} } catch {}
  return {
    provider:       stored.ttsProvider  || DEFAULT_TTS_PROVIDER,
    voiceId:        stored.ttsVoiceId   || DEFAULT_DOUBAO_VOICE_ID,
    doubaoKey:      stored.doubaoKey    || process.env.DOUBAO_TTS_API_KEY || '',
    doubaoResourceId: stored.doubaoResourceId || process.env.DOUBAO_TTS_RESOURCE_ID || '',
    doubaoSpeechRate: normalizeDoubaoSpeechRate(
      stored.doubaoSpeechRate ?? process.env.DOUBAO_TTS_SPEECH_RATE,
    ),
    minimaxKey:     process.env.MINIMAX_API_KEY || stored.minimaxKey || getMinimaxKey() || (config.provider === 'minimax' ? config.apiKey : '') || '',
    openaiKey:      stored.openaiTtsKey  || '',
    openaiBaseURL:  stored.openaiTtsBaseURL || '',
    elevenLabsKey:  stored.elevenLabsKey || '',
    volcanoAppId:   stored.volcanoAppId  || '',
    volcanoToken:   stored.volcanoToken  || '',
  }
}

export function setTTSConfig(updates) {
  const existing = readExistingStoredConfig()
  const current = existing.tts || {}
  const next = { ...current }
  for (const [key, val] of Object.entries(updates)) {
    if (!TTS_CONFIG_KEYS.includes(key)) continue
    const trimmed = settingText(val, key)
    if (trimmed) next[key] = trimmed
    else delete next[key]
  }
  writeStoredConfig({ ...existing, tts: next })
}

// ── Embedding config ──────────────────────────────────────────────────────────
// 记忆向量召回只用本地离线模型（transformers.js + onnxruntime-node 跑 ONNX），不依赖任何云端 API。
// 零配置开箱即用：config.json 的 "embedding" 块可不存在；存在时仅 model / timeoutMs 有意义。
//   model:     本地 ONNX 模型 HF 仓库 id（缺省走 LOCAL_DEFAULT_MODEL）
//   timeoutMs: 可选，覆盖向量召回硬超时（默认 1500ms）
// 首次运行会下载 ~330MB 中文嵌入模型到 userData/data/models，之后离线可用。

const EMBEDDING_CONFIG_KEYS = ['model', 'timeoutMs']

// 本地默认模型：中文为主、量化后体积/速度均衡的小型 ONNX 模型。
const LOCAL_DEFAULT_MODEL = 'Xenova/bge-large-zh-v1.5'
const LOCAL_DEFAULT_DIMS = 1024

// 解析有效本地模型名：只认 HF 仓库 id 形态（owner/name），过滤掉残留的云端模型名
// （如 'text-embedding-3-small'），避免拿云端名当本地模型加载导致召回静默失效。
function resolveLocalModel(stored) {
  const m = typeof stored?.model === 'string' ? stored.model.trim() : ''
  return /^[^/\s]+\/[^/\s]+$/.test(m) ? m : LOCAL_DEFAULT_MODEL
}

// 仅保留 local 预设（云端 provider 已移除）。供 api 的 /settings/embedding 视图使用。
export const EMBEDDING_PROVIDER_PRESETS = {
  local: { baseURL: '', defaultModel: LOCAL_DEFAULT_MODEL, defaultDims: LOCAL_DEFAULT_DIMS, local: true },
}

let _embeddingBlockCache = null
let _embeddingBlockCacheMtime = -1

function readEmbeddingBlock() {
  let mtime = -1
  try {
    mtime = fs.statSync(paths.configFile).mtimeMs
  } catch {
    // config 文件不存在或访问失败：直接返回 {}，不缓存（让下次有机会重试）
    return {}
  }

  if (_embeddingBlockCache !== null && mtime === _embeddingBlockCacheMtime) {
    return _embeddingBlockCache
  }

  let block = {}
  try {
    const raw = JSON.parse(fs.readFileSync(paths.configFile, 'utf-8'))
    if (raw?.embedding && typeof raw.embedding === 'object') {
      block = raw.embedding
    }
  } catch {
    block = {}
  }

  _embeddingBlockCache = block
  _embeddingBlockCacheMtime = mtime
  return block
}

// 前端可见视图。provider 恒为 'local'，model 缺省走默认，永远 configured=true（零配置）。
export function getEmbeddingConfig() {
  const stored = readEmbeddingBlock()
  const model = resolveLocalModel(stored)
  const timeoutMs = Number.isFinite(stored.timeoutMs) ? stored.timeoutMs : null
  return { provider: 'local', model, dimensions: LOCAL_DEFAULT_DIMS, timeoutMs, configured: true }
}

// Backend-only：供 src/embedding.js 内部用。强制本地，忽略任何残留的云端字段。
export function getEmbeddingCredentials() {
  const stored = readEmbeddingBlock()
  const model = resolveLocalModel(stored)
  return {
    provider: 'local',
    model,
    apiKey: '',
    baseURL: '',
    dimensions: LOCAL_DEFAULT_DIMS,
    timeoutMs: Number.isFinite(stored.timeoutMs) ? stored.timeoutMs : null,
  }
}

export function setEmbeddingConfig(updates) {
  const existing = readExistingStoredConfig()
  const current = existing.embedding || {}
  const next = { ...current }
  for (const [key, val] of Object.entries(updates || {})) {
    if (!EMBEDDING_CONFIG_KEYS.includes(key)) continue
    if (key === 'dimensions' || key === 'timeoutMs') {
      const n = Number(val)
      if (Number.isFinite(n) && n > 0) next[key] = n
      else delete next[key]
      continue
    }
    const trimmed = settingText(val, key)
    if (trimmed) next[key] = trimmed
    else delete next[key]
  }
  writeStoredConfig({ ...existing, embedding: next })
}

export const __internals = {
  DEEPSEEK_MODELS,
  MINIMAX_MODELS,
  OPENAI_MODELS,
  QWEN_MODELS,
  MOONSHOT_MODELS,
  ZHIPU_MODELS,
  MIMO_MODELS,
  getProviderModelFallbacks,
  normalizeModel,
  shouldOmitSamplingForProviderModel,
  buildPingParams,
}
