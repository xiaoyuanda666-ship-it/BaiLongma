import { createMarkdownBody } from "./markdown.js";
import { getUiClientId } from "./api-client.js";
import { formatDateTime, t } from "./i18n/index.js";
import { clientRequestPerformance } from "./request-performance.js";

async function postTimedMessage(url, payload, prepareStartedAt) {
  const serializeStartedAt = performance.now();
  const body = JSON.stringify(payload);
  const dispatchAt = performance.now();
  const clientPrepareMs = serializeStartedAt - prepareStartedAt;
  const clientSerializeMs = dispatchAt - serializeStartedAt;
  if (url.endsWith("/message")) {
    clientRequestPerformance.begin(payload.client_message_id, prepareStartedAt);
    clientRequestPerformance.dispatched(payload);
  }
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Bailongma-Client-Prepare-Ms": clientPrepareMs.toFixed(3),
      "X-Bailongma-Client-Serialize-Ms": clientSerializeMs.toFixed(3),
    },
    body,
  });
  clientRequestPerformance.accepted({
    client_message_id: payload.client_message_id,
    request_id: response.headers.get("X-Bailongma-Request-ID"),
  });
  // POST acknowledgement is distinct from a model token. No message content,
  // paths, or credentials are included in this diagnostic record.
  console.info("[performance-client]", {
    requestId: response.headers.get("X-Bailongma-Request-ID"),
    clientPrepareMs: Math.round(clientPrepareMs * 100) / 100,
    clientSerializeMs: Math.round(clientSerializeMs * 100) / 100,
    dispatchToAcceptedHeadersMs: Math.round((performance.now() - dispatchAt) * 100) / 100,
  });
  return response;
}

// 把数据库/事件里的细粒度 channel 名转成 UI 友好的简化标签
export function friendlyChannelLabel(channel) {
  if (!channel) return "";
  const c = String(channel).toUpperCase();
  if (c === "WECHAT_CLAWBOT" || c === "WECHAT_OFFICIAL" || c === "WECHAT") return "WeChat";
  if (c === "WECOM") return "WeCom";
  if (c === "DISCORD") return "Discord";
  if (c === "FEISHU") return "Feishu";
  return "";
}

export function shouldAttachSystemScreenshot() {
  return false;
}

// 中文、日文等输入法确认候选时也会产生 Enter keydown。macOS 上 Chromium
// 通常通过 isComposing 标记它，部分输入法/版本则只暴露 keyCode 229。
export function isImeComposing(event, compositionActive = false) {
  return Boolean(
    compositionActive
    || event?.isComposing
    || event?.keyCode === 229
    || event?.which === 229
  );
}

export function initChat({
  apiBase,
  historyPageSize,
  activationWarmupKey,
  getAgentName,
  defaultInputPlaceholder,
  isSpacePttEnabled = () => true,
  onUserMessage = null,
  openSettings = null,
} = {}) {
  const CHAT_PIN_STORAGE_KEY = "bailongma-chat-pinned";
  const chatHistory = document.getElementById("chat-history");
  const chatMessages = document.getElementById("chat-messages");
  const msgInput = document.getElementById("msg-input");
  const chatArea = document.getElementById("chat-area");
  const chatPinButton = document.getElementById("chat-pin-button");
  const sendBtn = document.getElementById("send-btn");
  const pasteAttachments = document.getElementById("paste-attachments");
  const dropOverlay = document.getElementById("chat-drop-overlay");

  let inputLocked = false;
  const pendingLocalSends = new Set();
  const pendingPastedImages = [];
  let closeTimer = null;
  let chatPinned = false;
  let hasPendingJarvisMessage = false;
  let pendingMessageDismissed = false;
  let compositionActive = false;
  let liveEl = null;  // 正在流式输出的 jarvis 气泡（边收 token 边重渲染），message 事件到达后定稿
  let audioCtx = null;
  let audioUnlocked = false;
  let warmupTimer = null;
  let historySyncPromise = null;
  let olderHistoryPromise = null;
  let historyInitialized = false;
  let oldestHistoryId = "";
  let hasOlderHistory = true;
  const renderedMessageIds = new Set();
  const pendingClientMessages = new Map();
  const recentRenderedKeys = new Map();
  const RENDER_DEDUPE_TTL_MS = 2 * 60 * 1000;
  const CHAT_BOTTOM_THRESHOLD_PX = 32;

  const PUSH_TO_TALK_PLACEHOLDER = t("shell.holdSpace");
  const MAX_PASTED_IMAGES = 8;
  const MAX_PASTED_IMAGE_BYTES = 12 * 1024 * 1024;
  const MAX_DROPPED_RESOURCES = 8;
  const MAX_DROPPED_RESOURCE_BYTES = 20 * 1024 * 1024;
  const MAX_DROPPED_RESOURCE_TOTAL_BYTES = 40 * 1024 * 1024;

  function normalizeMessageId(value) {
    if (value === undefined || value === null || value === "") return "";
    return String(value);
  }

  function renderedKey(role, text, label) {
    const cleanText = String(text || "").replace(/\s+/g, " ").trim();
    if (!cleanText) return "";
    return `${role || ""}\n${label || ""}\n${cleanText}`;
  }

  function pruneRenderedKeys(now = Date.now()) {
    for (const [key, ts] of recentRenderedKeys) {
      if (now - ts > RENDER_DEDUPE_TTL_MS) recentRenderedKeys.delete(key);
    }
  }

  function isNearChatBottom() {
    const distance = chatMessages.scrollHeight - chatMessages.clientHeight - chatMessages.scrollTop;
    return distance <= CHAT_BOTTOM_THRESHOLD_PX;
  }

  function scrollChatToBottomIfFollowing(wasNearBottom) {
    if (wasNearBottom) chatMessages.scrollTop = chatMessages.scrollHeight;
  }

  function claimRenderedMessage({ messageId, role, text, label, source = "event", dedupe = true } = {}) {
    const id = normalizeMessageId(messageId);
    const now = Date.now();
    pruneRenderedKeys(now);
    if (id && renderedMessageIds.has(id)) return false;
    const key = renderedKey(role, text, label);
    const allowContentDedupe = source === "history" || !id;
    if (dedupe && allowContentDedupe && key && recentRenderedKeys.has(key)) {
      if (id) renderedMessageIds.add(id);
      return false;
    }
    if (id) renderedMessageIds.add(id);
    if (key && (!id || dedupe === false)) recentRenderedKeys.set(key, now);
    return true;
  }

  // 多行输入：每次内容变化时把高度重置为内容实际高度（上限由 CSS max-height 接管、超出后内部滚动）。
  function autoGrowInput() {
    msgInput.style.height = "auto";
    msgInput.style.height = msgInput.scrollHeight + "px";
  }

  // 聚焦输入框时提示发消息，未聚焦时提示语音输入
  function idlePlaceholder() {
    return document.activeElement === msgInput || !isSpacePttEnabled()
      ? defaultInputPlaceholder()
      : PUSH_TO_TALK_PLACEHOLDER;
  }

  function formatMessageTime(timestamp) {
    const date = timestamp ? new Date(timestamp) : new Date();
    if (!Number.isFinite(date.getTime())) return "";
    return formatDateTime(date, { hour: "2-digit", minute: "2-digit", hour12: false });
  }

  function parseResourceMetadata(value) {
    if (Array.isArray(value)) return value.filter(item => item && typeof item === "object");
    try {
      const parsed = JSON.parse(String(value || ""));
      return Array.isArray(parsed) ? parsed.filter(item => item && typeof item === "object") : [];
    } catch {
      return [];
    }
  }

  function formatResourceBytes(value) {
    const bytes = Math.max(0, Number(value) || 0);
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MB`;
  }

  function resourceExtension(name = "") {
    const match = String(name || "").match(/\.([a-z0-9]{1,8})$/i);
    return (match?.[1] || "FILE").toUpperCase();
  }

  function resourceStateText(state = "pending", detail = "") {
    if (state === "uploading") return t("shell.resourceUploading");
    if (state === "consumed") return t("shell.resourceConsumed");
    if (state === "failed") return detail || t("shell.resourceFailed");
    return t("shell.resourcePending");
  }

  function createResourceMessageBody(resources = [], state = "pending", detail = "") {
    const body = document.createElement("div");
    body.className = "chat-resource-body";
    const list = document.createElement("div");
    list.className = "chat-resource-list";

    resources.forEach(resource => {
      const href = String(resource.url || resource.preview_url || "");
      const item = document.createElement(href ? "a" : "div");
      item.className = "chat-resource-item";
      if (href && item.tagName === "A") {
        item.href = href;
        item.target = "_blank";
        item.rel = "noopener noreferrer";
      }

      if (resource.kind === "image" || String(resource.mime || "").startsWith("image/")) {
        const image = document.createElement("img");
        image.className = "chat-resource-thumb";
        image.src = String(resource.preview_url || resource.url || "");
        image.alt = String(resource.name || "image");
        image.draggable = false;
        item.appendChild(image);
      } else {
        const icon = document.createElement("span");
        icon.className = "chat-resource-icon";
        icon.textContent = resourceExtension(resource.name);
        item.appendChild(icon);
      }

      const copy = document.createElement("span");
      copy.className = "chat-resource-copy";
      const name = document.createElement("span");
      name.className = "chat-resource-name";
      name.textContent = String(resource.name || "resource");
      name.title = name.textContent;
      const resourceDetail = document.createElement("span");
      resourceDetail.className = "chat-resource-detail";
      resourceDetail.textContent = [
        String(resource.mime || "").replace(/^application\//, ""),
        formatResourceBytes(resource.size),
      ].filter(Boolean).join(" · ");
      copy.append(name, resourceDetail);
      item.appendChild(copy);
      list.appendChild(item);
    });

    const status = document.createElement("div");
    status.className = "chat-resource-state";
    status.textContent = resourceStateText(state, detail);
    body.append(list, status);
    return body;
  }

  function setComposerLocked(locked, reason = "") {
    inputLocked = locked;
    msgInput.disabled = locked;
    sendBtn.disabled = locked;
    msgInput.placeholder = locked ? (reason || t("shell.systemPreparing")) : idlePlaceholder();
  }

  function releaseWarmupLock() {
    if (warmupTimer) {
      clearTimeout(warmupTimer);
      warmupTimer = null;
    }
    try { sessionStorage.removeItem(activationWarmupKey); } catch {}
    setComposerLocked(false);
  }

  function applyActivationWarmupLock() {
    let until = 0;
    try {
      until = Number(sessionStorage.getItem(activationWarmupKey) || 0);
    } catch {}

    const remaining = until - Date.now();
    if (remaining <= 0) {
      releaseWarmupLock();
      return;
    }

    const seconds = Math.max(1, Math.ceil(remaining / 1000));
    setComposerLocked(true, t("format.warmup", { seconds }));
    if (warmupTimer) clearTimeout(warmupTimer);
    warmupTimer = setTimeout(releaseWarmupLock, remaining);
  }

  function isHoveringChat() {
    return chatArea.matches(":hover") || chatHistory.matches(":hover") || chatMessages.matches(":hover");
  }

  function readPinnedPreference() {
    try { return localStorage.getItem(CHAT_PIN_STORAGE_KEY) === "1"; } catch { return false; }
  }

  function setChatPinned(pinned, { persist = true } = {}) {
    chatPinned = Boolean(pinned);
    chatArea.classList.toggle("chat-pinned", chatPinned);
    chatPinButton?.setAttribute("aria-pressed", String(chatPinned));
    chatPinButton?.setAttribute("aria-label", chatPinned ? t("shell.unpinChat") : t("shell.pinChat"));
    if (chatPinButton) chatPinButton.title = chatPinned ? t("shell.unpin") : t("shell.pinChat");
    if (persist) {
      try { localStorage.setItem(CHAT_PIN_STORAGE_KEY, chatPinned ? "1" : "0"); } catch {}
    }
    if (chatPinned) {
      if (closeTimer) { clearTimeout(closeTimer); closeTimer = null; }
      chatHistory.classList.add("open");
      chatArea.classList.remove("wc-collapsed", "ty-collapsed");
    }
    window.dispatchEvent(new CustomEvent("bailongma:chat-pin", {
      detail: { pinned: chatPinned },
    }));
  }

  function ensureAudioContext() {
    if (!audioCtx) {
      if (!audioUnlocked) return null;  // Don't create before a user gesture — avoids Chrome autoplay warning
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return null;
      try { audioCtx = new AudioCtx(); } catch { return null; }
    }
    return audioCtx;
  }

  function unlockAudioOnFirstGesture() {
    const unlock = () => {
      if (audioUnlocked) return;
      audioUnlocked = true;
      // Create/resume AudioContext only after the first user gesture — avoids Chrome autoplay policy warning
      const ctx = ensureAudioContext();
      if (ctx && ctx.state === "suspended") {
        ctx.resume().catch(() => {});
      }
      window.removeEventListener("pointerdown", unlock, true);
      window.removeEventListener("keydown", unlock, true);
      window.removeEventListener("touchstart", unlock, true);
    };
    window.addEventListener("pointerdown", unlock, true);
    window.addEventListener("keydown", unlock, true);
    window.addEventListener("touchstart", unlock, true);
  }

  async function playJarvisAlert() {
    // 消息提示音已取消：很多用户在深夜处理工作，不希望任何声音打扰（含文本回复与语音识别后的回复）。
    // 这里直接返回，让两个调用点（普通消息 / 流式直播气泡）静默。TTS 朗读不受影响。
    return;
    // eslint-disable-next-line no-unreachable
    const ctx = ensureAudioContext();
    if (!ctx) return;
    try { if (ctx.state === "suspended") await ctx.resume(); } catch { return; }
    if (ctx.state !== "running") return;
    const now = ctx.currentTime;
    const master = ctx.createGain();
    master.gain.setValueAtTime(0.0001, now);
    master.gain.exponentialRampToValueAtTime(0.3, now + 0.02);
    master.gain.exponentialRampToValueAtTime(0.18, now + 0.28);
    master.gain.exponentialRampToValueAtTime(0.0001, now + 0.6);
    master.connect(ctx.destination);

    const oscA = ctx.createOscillator();
    oscA.type = "sine";
    oscA.frequency.setValueAtTime(740, now);
    oscA.frequency.exponentialRampToValueAtTime(880, now + 0.18);
    oscA.connect(master);

    const oscB = ctx.createOscillator();
    oscB.type = "triangle";
    oscB.frequency.setValueAtTime(1110, now + 0.12);
    oscB.frequency.exponentialRampToValueAtTime(1320, now + 0.34);
    oscB.connect(master);

    oscA.start(now); oscA.stop(now + 0.32);
    oscB.start(now + 0.12); oscB.stop(now + 0.5);

    oscA.addEventListener("ended", () => oscA.disconnect(), { once: true });
    oscB.addEventListener("ended", () => oscB.disconnect(), { once: true });
    setTimeout(() => master.disconnect(), 700);
  }

  function isTyping() {
    return document.activeElement === msgInput || msgInput.value.trim().length > 0 || pendingPastedImages.length > 0;
  }

  async function fetchChatHistory({ beforeId = "" } = {}) {
    try {
      const url = new URL("/conversations", `${apiBase}/`);
      url.searchParams.set("limit", String(historyPageSize));
      if (beforeId) url.searchParams.set("before_id", String(beforeId));
      const res = await fetch(url);
      if (!res.ok) return null;
      const rows = await res.json();
      if (!Array.isArray(rows)) return null;
      const messages = rows
        .filter(r => r && (r.role === "user" || r.role === "jarvis") && typeof r.content === "string")
        .map(r => {
          // 外部渠道判定：channel 非空且不是本地（TUI/API），或 from_id 仍带外部前缀（兼容历史数据）
          const channel = (r.channel || "").toUpperCase();
          if (r.role === "user" && channel === "RESOURCE") {
            return {
              role: "user",
              text: r.content,
              label: t("shell.resourceLabel"),
              messageId: r.id,
              timestamp: r.timestamp,
              channel,
              resources: parseResourceMetadata(r.resource_metadata || r.resourceMetadata),
              resourceState: r.resource_state || r.resourceState || "pending",
            };
          }
          const isExternal =
            r.role === "user"
            && ((channel && channel !== "TUI" && channel !== "API" && channel !== "SYSTEM" && channel !== "REMINDER" && channel !== "APP_SIGNAL" && channel !== "VOICE" && channel !== "语音识别")
                || /^(wechat|discord|feishu|wecom):/i.test(r.from_id || ""));
          if (isExternal) {
            const label = friendlyChannelLabel(r.channel) || r.from_id;
            return { role: "external", text: r.content, label, messageId: r.id, timestamp: r.timestamp };
          }
          const retraction = r.retracted ? {
            retracted: true,
            retractStatus: r.retract_status || "",
            retractScope: r.retract_scope || "",
            retractError: r.retract_error || "",
          } : {};
          return { role: r.role, text: r.content, messageId: r.id, timestamp: r.timestamp, channel, ...retraction };
        });
      return { messages, rowCount: rows.length };
    } catch { return null; }
  }

  function openChat(autoClose = false) {
    chatHistory.classList.add("open");
    if (closeTimer) { clearTimeout(closeTimer); closeTimer = null; }
    if (autoClose && (!hasPendingJarvisMessage || pendingMessageDismissed) && !isTyping()) scheduleClose(4500);
  }

  function closeChat() {
    if (chatPinned || (hasPendingJarvisMessage && !pendingMessageDismissed) || isTyping() || isHoveringChat()) return;
    chatHistory.classList.remove("open");
  }

  function scheduleClose(ms = 100) {
    if (chatPinned || (hasPendingJarvisMessage && !pendingMessageDismissed) || isTyping() || isHoveringChat()) return;
    if (closeTimer) clearTimeout(closeTimer);
    closeTimer = setTimeout(closeChat, ms);
  }

  function addMsg(role, text, options = {}) {
    const {
      alert = role === "jarvis",
      pending = true,
      label,
      messageId,
      clientMessageId,
      source = "event",
      dedupe = true,
      forceScroll = false,
      prepend = false,
      timestamp = null,
      channel = "",
      resources = [],
      resourceState = "",
      resourceDetail = "",
      retracted = false,
      retractStatus = "",
      retractScope = "",
      retractError = "",
    } = options;
    const isResourceMessage = String(channel || "").toUpperCase() === "RESOURCE" || resources.length > 0;
    const defaultLabel = isResourceMessage
      ? t("shell.resourceLabel")
      : (role === "user" ? "You" : role === "jarvis" ? getAgentName() : "Peer");
    const labelText = label || defaultLabel;
    if (!claimRenderedMessage({ messageId, role, text, label: labelText, source, dedupe })) return false;
    const shouldScrollToBottom = !prepend && (forceScroll || isNearChatBottom());
    const div = document.createElement("div");
    div.className = `msg msg-${role}`;
    if (isResourceMessage) {
      div.classList.add("msg-resource");
      div.dataset.resourceState = resourceState || "pending";
      div.dataset.resourcePreview = JSON.stringify(resources);
    }
    const normalizedId = normalizeMessageId(messageId);
    if (normalizedId) div.dataset.messageId = normalizedId;
    const normalizedClientMessageId = normalizeMessageId(clientMessageId);
    if (normalizedClientMessageId) {
      div.dataset.clientMessageId = normalizedClientMessageId;
      pendingClientMessages.set(normalizedClientMessageId, div);
    }
    const meta = document.createElement("span");
    meta.className = "msg-meta";
    const labelSpan = document.createElement("span");
    labelSpan.className = "msg-label";
    labelSpan.textContent = labelText;
    meta.appendChild(labelSpan);
    const timeSpan = document.createElement("time");
    timeSpan.className = "msg-time";
    timeSpan.dateTime = timestamp || new Date().toISOString();
    timeSpan.textContent = formatMessageTime(timestamp);
    if (timestamp) timeSpan.title = formatDateTime(timestamp, {
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
    });
    meta.appendChild(timeSpan);
    div.appendChild(meta);
    div.appendChild(isResourceMessage
      ? createResourceMessageBody(resources, resourceState || "pending", resourceDetail)
      : createMarkdownBody(text));
    const isRetracted = retracted === true || (normalizedId && retractedMessageIds.has(normalizedId));
    if (isRetracted) {
      applyRetractionState(div, {
        status: retractStatus || "retracted",
        scope: retractScope || "local",
        error: retractError || "",
      });
    } else if (role === "jarvis" && normalizedId) {
      addRetractButton(div, normalizedId);
    }
    if (prepend) chatMessages.insertBefore(div, chatMessages.firstChild);
    else chatMessages.appendChild(div);

    // 历史渲染不应改变“有新回复待查看”等实时会话状态。
    if (source !== "history") {
      if (role === "jarvis") {
        hasPendingJarvisMessage = pending;
        pendingMessageDismissed = !pending;
        if (alert) playJarvisAlert();
        if (pending) openChat();
      } else if (role === "user") {
        hasPendingJarvisMessage = false;
        pendingMessageDismissed = false;
      }
    }

    if (!prepend) scrollChatToBottomIfFollowing(shouldScrollToBottom);
    return div;
  }

  function reconcileSentMessage(clientMessageId, conversationId) {
    const clientId = normalizeMessageId(clientMessageId);
    if (!clientId) return false;
    const element = pendingClientMessages.get(clientId)
      || chatMessages.querySelector(`[data-client-message-id="${CSS.escape(clientId)}"]`);
    if (!element) return false;
    const messageId = normalizeMessageId(conversationId);
    if (messageId) {
      element.dataset.messageId = messageId;
      renderedMessageIds.add(messageId);
    }
    pendingClientMessages.delete(clientId);
    return true;
  }

  function updateResourceMessageElement(element, {
    resources = null,
    state = "pending",
    detail = "",
    conversationId = "",
  } = {}) {
    if (!element) return false;
    const previousResources = parseResourceMetadata(element.dataset.resourcePreview || "[]");
    if (resources) {
      for (const resource of previousResources) {
        if (String(resource.preview_url || "").startsWith("blob:")) {
          try { URL.revokeObjectURL(resource.preview_url); } catch {}
        }
      }
    }
    const nextResources = resources || previousResources;
    element.classList.add("msg-resource");
    element.dataset.resourceState = state;
    element.dataset.resourcePreview = JSON.stringify(nextResources);
    if (conversationId) {
      element.dataset.messageId = normalizeMessageId(conversationId);
      renderedMessageIds.add(normalizeMessageId(conversationId));
    }
    element.querySelector(".chat-resource-body")?.replaceWith(
      createResourceMessageBody(nextResources, state, detail),
    );
    return true;
  }

  function reconcileResourceMessage(clientMessageId, conversationId, resources = [], state = "pending") {
    const clientId = normalizeMessageId(clientMessageId);
    const element = pendingClientMessages.get(clientId)
      || (clientId ? chatMessages.querySelector(`[data-client-message-id="${CSS.escape(clientId)}"]`) : null);
    if (!element) return false;
    pendingClientMessages.delete(clientId);
    return updateResourceMessageElement(element, {
      resources,
      state,
      conversationId,
    });
  }

  function markResourceMessagesConsumed(ids = []) {
    for (const id of Array.isArray(ids) ? ids : []) {
      const normalized = normalizeMessageId(id);
      if (!normalized) continue;
      const element = chatMessages.querySelector(`[data-message-id="${CSS.escape(normalized)}"]`);
      if (element?.classList.contains("msg-resource")) {
        updateResourceMessageElement(element, { state: "consumed" });
      }
    }
  }

  const retractingMessageIds = new Set();
  const retractedMessageIds = new Set();

  function retractionStateFromData(data = {}) {
    const retraction = data?.retraction && typeof data.retraction === "object" ? data.retraction : {};
    return {
      status: retraction.status || data.retract_status || data.status || "retracted",
      scope: retraction.scope || data.retract_scope || data.scope || "local",
      error: retraction.error || data.retract_error || data.error || "",
    };
  }

  function applyRetractionState(element, { status = "retracted", scope = "local", error = "" } = {}) {
    if (!element) return false;
    const localOnly = status === "local_only";
    element.classList.add("msg-retracted");
    element.dataset.retractStatus = status;
    element.dataset.retractScope = scope;
    element.querySelector(".msg-retract-btn")?.remove();
    element.querySelector(".msg-retract-error")?.remove();
    let note = element.querySelector(".msg-retract-note");
    if (!note) {
      note = document.createElement("div");
      note.className = "msg-retract-note";
      element.appendChild(note);
    }
    note.textContent = localOnly ? t("chat.retractedLocalOnly") : t("chat.retracted");
    note.title = error || "";
    return true;
  }

  function addRetractButton(element, messageId) {
    if (!element || element.querySelector(".msg-retract-btn")) return;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "msg-retract-btn";
    button.textContent = t("chat.retract");
    button.setAttribute("aria-label", t("chat.retract"));
    button.addEventListener("click", () => void retractMessage(messageId, element, button));
    element.appendChild(button);
  }

  async function retractMessage(messageId, element, button) {
    const id = normalizeMessageId(messageId);
    if (!id || retractingMessageIds.has(id)) return false;
    retractingMessageIds.add(id);
    button.disabled = true;
    button.textContent = t("chat.retracting");
    try {
      const response = await fetch(`${apiBase}/messages/${encodeURIComponent(id)}/retract`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({}),
      });
      let data = {};
      try { data = await response.json(); } catch {}
      if (!response.ok || data?.ok !== true) {
        throw new Error(data?.error || `HTTP ${response.status}`);
      }
      applyRetractionState(element, retractionStateFromData(data));
      return true;
    } catch (error) {
      if (element?.classList.contains("msg-retracted")) return true;
      if (button?.isConnected) {
        button.disabled = false;
        button.textContent = t("chat.retract");
      }
      let errorEl = element?.querySelector(".msg-retract-error");
      if (element && !errorEl) {
        errorEl = document.createElement("div");
        errorEl.className = "msg-retract-error";
        errorEl.setAttribute("role", "alert");
        element.appendChild(errorEl);
      }
      if (errorEl) errorEl.textContent = t("chat.retractFailed", { error: error?.message || String(error) });
      return false;
    } finally {
      retractingMessageIds.delete(id);
    }
  }

  function markMessageRetracted(conversationId, data = {}) {
    const id = normalizeMessageId(conversationId ?? data?.conversation_id ?? data?.conversationId);
    if (!id) return false;
    retractedMessageIds.add(id);
    const element = chatMessages.querySelector(`[data-message-id="${CSS.escape(id)}"]`);
    if (!element) return false;
    return applyRetractionState(element, retractionStateFromData(data));
  }

  function restoreChatHistory() {
    if (historySyncPromise) return historySyncPromise;
    historySyncPromise = fetchChatHistory().then(page => {
      if (!page) return [];
      const { messages, rowCount } = page;
      messages.forEach(i => addMsg(i.role, i.text, {
        persist: false,
        alert: false,
        pending: false,
        label: i.label,
        messageId: i.messageId,
        source: "history",
        timestamp: i.timestamp,
        channel: i.channel,
        resources: i.resources || [],
        resourceState: i.resourceState || "",
        retracted: i.retracted === true,
        retractStatus: i.retractStatus || "",
        retractScope: i.retractScope || "",
        retractError: i.retractError || "",
      }));
      if (!historyInitialized || !oldestHistoryId) {
        oldestHistoryId = normalizeMessageId(messages[0]?.messageId);
        hasOlderHistory = rowCount >= historyPageSize;
      }
      historyInitialized = true;
      if (messages.length) {
        pendingMessageDismissed = true;
      }
      return messages;
    }).finally(() => {
      historySyncPromise = null;
    });
    return historySyncPromise;
  }

  function loadOlderHistory() {
    if (olderHistoryPromise || !historyInitialized || !hasOlderHistory || !oldestHistoryId) {
      return olderHistoryPromise || Promise.resolve([]);
    }
    const beforeId = oldestHistoryId;
    olderHistoryPromise = fetchChatHistory({ beforeId }).then(page => {
      if (!page) return [];
      const { messages, rowCount } = page;
      if (!messages.length) {
        hasOlderHistory = false;
        return [];
      }

      const previousScrollTop = chatMessages.scrollTop;
      const previousScrollHeight = chatMessages.scrollHeight;
      const anchor = chatMessages.firstElementChild;
      const previousAnchorTop = anchor?.getBoundingClientRect().top ?? 0;
      for (let index = messages.length - 1; index >= 0; index -= 1) {
        const item = messages[index];
        addMsg(item.role, item.text, {
          persist: false,
          alert: false,
          pending: false,
          label: item.label,
          messageId: item.messageId,
          source: "history",
          prepend: true,
          timestamp: item.timestamp,
          channel: item.channel,
          resources: item.resources || [],
          resourceState: item.resourceState || "",
        });
      }
      oldestHistoryId = normalizeMessageId(messages[0]?.messageId) || oldestHistoryId;
      hasOlderHistory = rowCount >= historyPageSize;
      const addedHeight = chatMessages.scrollHeight - previousScrollHeight;
      chatMessages.scrollTop = previousScrollTop + addedHeight;
      if (anchor) {
        const remainingShift = anchor.getBoundingClientRect().top - previousAnchorTop;
        if (remainingShift) chatMessages.scrollTop += remainingShift;
      }
      return messages;
    }).finally(() => {
      olderHistoryPromise = null;
    });
    return olderHistoryPromise;
  }

  chatMessages.addEventListener("scroll", () => {
    if (chatMessages.scrollTop <= 48) loadOlderHistory();
  }, { passive: true });

  // text 显式传入时直接发送、不经过输入框（语音识别用：voice 完全不在 msg-input 留草稿）；
  // 不传 text 则保持原行为，从输入框读取并清空。
  function newClientMessageId() {
    const cryptoObj = globalThis.crypto;
    if (cryptoObj?.randomUUID) return cryptoObj.randomUUID();
    const rand = Math.random().toString(36).slice(2, 10);
    return `local-${Date.now().toString(36)}-${rand}`;
  }

  function localSendKey(channel, text, attachments = []) {
    const mediaKey = attachments
      .map(item => `${item.id || ""}:${item.name || ""}:${String(item.data_url || "").length}`)
      .join("|");
    return `${String(channel || "TUI").toUpperCase()}\n${String(text || "").trim()}\n${mediaKey}`;
  }

  function safeMarkdownAlt(value, fallback = "image") {
    return String(value || fallback).replace(/[\]\r\n]/g, " ").trim() || fallback;
  }

  function markdownImage(dataUrl, alt = "image") {
    return `![${safeMarkdownAlt(alt)}](${dataUrl})`;
  }

  function appendAttachmentMarkdown(content = "", attachments = []) {
    const images = attachments
      .filter(item => item?.data_url)
      .map(item => markdownImage(item.data_url, item.alt || item.name || "image"));
    return [images.join("\n"), String(content || "").trim()].filter(Boolean).join("\n\n");
  }

  function imageExtFromMime(mime = "") {
    const type = String(mime || "").split(";")[0].trim().toLowerCase();
    if (type === "image/jpeg" || type === "image/jpg") return ".jpg";
    if (type === "image/gif") return ".gif";
    if (type === "image/webp") return ".webp";
    if (type === "image/bmp") return ".bmp";
    return ".png";
  }

  function readFileAsDataUrl(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ""));
      reader.onerror = () => reject(reader.error || new Error("failed to read pasted image"));
      reader.readAsDataURL(file);
    });
  }

  function collectClipboardImageFiles(event) {
    const data = event.clipboardData;
    if (!data) return [];
    const files = [];
    const seen = new Set();
    const pushFile = (file) => {
      if (!file || !String(file.type || "").startsWith("image/")) return;
      const key = `${file.name || ""}:${file.type || ""}:${file.size || 0}:${file.lastModified || 0}`;
      if (seen.has(key)) return;
      seen.add(key);
      files.push(file);
    };

    for (const item of Array.from(data.items || [])) {
      if (item?.kind === "file" && String(item.type || "").startsWith("image/")) {
        pushFile(item.getAsFile());
      }
    }
    for (const file of Array.from(data.files || [])) pushFile(file);
    return files;
  }

  function renderPastedImages() {
    if (!pasteAttachments) return;
    pasteAttachments.replaceChildren();
    pasteAttachments.hidden = pendingPastedImages.length === 0;
    pendingPastedImages.forEach((item, index) => {
      const shell = document.createElement("div");
      shell.className = "paste-attachment";

      const img = document.createElement("img");
      img.src = item.data_url;
      img.alt = item.alt || "pasted image";
      img.draggable = false;
      shell.appendChild(img);

      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "paste-attachment-remove";
      remove.setAttribute("aria-label", "Remove image");
      remove.title = "Remove image";
      remove.textContent = "\u00d7";
      remove.addEventListener("click", (event) => {
        event.preventDefault();
        pendingPastedImages.splice(index, 1);
        renderPastedImages();
        try { msgInput.focus(); } catch {}
      });
      shell.appendChild(remove);

      pasteAttachments.appendChild(shell);
    });
  }

  function clearPastedImages() {
    pendingPastedImages.length = 0;
    renderPastedImages();
  }

  function snapshotPastedImages() {
    return pendingPastedImages.map(item => ({
      id: item.id,
      data_url: item.data_url,
      alt: item.alt || "pasted image",
      name: item.name || "pasted-image.png",
      source: "paste",
    }));
  }

  async function addPastedImageFiles(files = []) {
    const slots = Math.max(0, MAX_PASTED_IMAGES - pendingPastedImages.length);
    if (slots <= 0) return;
    const accepted = files
      .filter(file => {
        if (!file || file.size > MAX_PASTED_IMAGE_BYTES) {
          console.warn("[paste image] ignored oversized image");
          return false;
        }
        return true;
      })
      .slice(0, slots);
    if (!accepted.length) return;

    const images = await Promise.all(accepted.map(async (file, offset) => {
      try {
        const dataUrl = await readFileAsDataUrl(file);
        if (!/^data:image\//i.test(dataUrl)) return null;
        const ext = imageExtFromMime(file.type);
        return {
          id: newClientMessageId(),
          data_url: dataUrl,
          alt: "pasted image",
          name: file.name || `pasted-image-${pendingPastedImages.length + offset + 1}${ext}`,
        };
      } catch (error) {
        console.warn("[paste image]", error?.message || error);
        return null;
      }
    }));

    // Chromium/Electron may expose one pasted image through both clipboardData.items
    // and clipboardData.files. File metadata can differ, so dedupe after reading bytes.
    const seenDataUrls = new Set();
    for (const image of images) {
      if (!image || seenDataUrls.has(image.data_url)) continue;
      seenDataUrls.add(image.data_url);
      pendingPastedImages.push(image);
    }
    renderPastedImages();
    openChat();
  }

  function droppedFilePreview(file) {
    const mime = String(file?.type || "application/octet-stream");
    const resource = {
      name: String(file?.name || "resource"),
      mime,
      size: Number(file?.size || 0),
      kind: mime.startsWith("image/") ? "image" : "file",
    };
    if (resource.kind === "image") {
      try { resource.preview_url = URL.createObjectURL(file); } catch {}
    }
    return resource;
  }

  function addFailedResourceMessage(resources, detail) {
    const element = addMsg("user", resources.map(item => item.name).join("\n"), {
      label: t("shell.resourceLabel"),
      channel: "RESOURCE",
      resources,
      resourceState: "failed",
      resourceDetail: detail,
      dedupe: false,
      forceScroll: true,
    });
    openChat();
    return element;
  }

  async function stageDroppedResourceFiles(files = []) {
    const prepareStartedAt = performance.now();
    const selected = Array.from(files || []).filter(file => file instanceof File);
    if (!selected.length) return;
    const previews = selected.slice(0, MAX_DROPPED_RESOURCES).map(droppedFilePreview);
    const totalBytes = selected.reduce((sum, file) => sum + Number(file.size || 0), 0);
    if (
      selected.length > MAX_DROPPED_RESOURCES
      || selected.some(file => Number(file.size || 0) > MAX_DROPPED_RESOURCE_BYTES)
      || totalBytes > MAX_DROPPED_RESOURCE_TOTAL_BYTES
    ) {
      addFailedResourceMessage(previews, t("shell.resourceTooLarge"));
      return;
    }

    const clientMessageId = newClientMessageId();
    const element = addMsg("user", previews.map(item => item.name).join("\n"), {
      label: t("shell.resourceLabel"),
      channel: "RESOURCE",
      resources: previews,
      resourceState: "uploading",
      clientMessageId,
      dedupe: false,
      forceScroll: true,
    });
    openChat();

    try {
      const resources = await Promise.all(selected.map(async file => ({
        name: file.name || "resource",
        mime: file.type || "application/octet-stream",
        size: file.size || 0,
        data_url: await readFileAsDataUrl(file),
      })));
      const response = await postTimedMessage(`${apiBase}/message/resources`, {
        from_id: "ID:000001",
        client_id: getUiClientId(),
        client_message_id: clientMessageId,
        resources,
      }, prepareStartedAt);
      let responseBody = {};
      try { responseBody = await response.json(); } catch {}
      if (!response.ok) throw new Error(responseBody.error || `HTTP ${response.status}`);
      reconcileResourceMessage(
        responseBody.client_message_id || clientMessageId,
        responseBody.conversation_id || responseBody.conversationId,
        responseBody.resources || previews,
        responseBody.resource_state || "pending",
      );
    } catch (error) {
      pendingClientMessages.delete(clientMessageId);
      updateResourceMessageElement(element, {
        state: "failed",
        detail: error?.message || t("shell.resourceFailed"),
      });
      console.warn("[drop resources]", error?.message || error);
    }
  }

  let fileDragDepth = 0;
  function isFileDrag(event) {
    return Array.from(event?.dataTransfer?.types || []).includes("Files");
  }
  function isOwnedDropzone(event) {
    return Boolean(event?.target?.closest?.(".aivideo-dropzone"));
  }
  function hideDropOverlay() {
    fileDragDepth = 0;
    if (dropOverlay) dropOverlay.hidden = true;
  }

  window.addEventListener("dragenter", event => {
    if (!isFileDrag(event) || isOwnedDropzone(event) || event.defaultPrevented) return;
    event.preventDefault();
    fileDragDepth += 1;
    if (dropOverlay) dropOverlay.hidden = false;
  });
  window.addEventListener("dragover", event => {
    if (!isFileDrag(event) || isOwnedDropzone(event) || event.defaultPrevented) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
    if (dropOverlay) dropOverlay.hidden = false;
  });
  window.addEventListener("dragleave", event => {
    if (!isFileDrag(event) || isOwnedDropzone(event)) return;
    fileDragDepth = Math.max(0, fileDragDepth - 1);
    if (fileDragDepth === 0 && dropOverlay) dropOverlay.hidden = true;
  });
  window.addEventListener("drop", event => {
    if (!isFileDrag(event) || isOwnedDropzone(event) || event.defaultPrevented) return;
    event.preventDefault();
    const files = Array.from(event.dataTransfer?.files || []);
    hideDropOverlay();
    void stageDroppedResourceFiles(files);
  });

  async function send({ channel = null, label = null, text = null } = {}) {
    const prepareStartedAt = performance.now();
    if (inputLocked) return;
    const fromInput = (text == null);
    const rawContent = (fromInput ? msgInput.value : text).trim();
    const pastedAttachments = fromInput ? snapshotPastedImages() : [];
    if (!rawContent && pastedAttachments.length === 0) return;
    const pendingKey = localSendKey(channel, rawContent, pastedAttachments);
    if (pendingLocalSends.has(pendingKey)) return;
    pendingLocalSends.add(pendingKey);
    if (fromInput) {
      msgInput.value = "";
      clearPastedImages();
      autoGrowInput();
    }
    const prepared = { content: rawContent, displayContent: rawContent, attachments: [] };
    prepared.attachments = [...(prepared.attachments || []), ...pastedAttachments];
    prepared.displayContent = appendAttachmentMarkdown(prepared.displayContent || prepared.content, pastedAttachments);
    const content = prepared.content;
    if (!content && !prepared.attachments.length) {
      pendingLocalSends.delete(pendingKey);
      return;
    }
    // If onUserMessage returns a string, use it as the backend payload; if it returns false, skip the backend call
    const override = onUserMessage?.(content);
    const clientMessageId = newClientMessageId();
    addMsg("user", prepared.displayContent || content, {
      label: label || undefined,
      clientMessageId,
      dedupe: false,
      forceScroll: true,
    });
    openChat();
    scheduleClose(1000);
    if (override === false) {
      pendingLocalSends.delete(pendingKey);
      return;
    }

    try {
      const backendText = (typeof override === "string") ? override : content;
      const payload = {
        content: backendText,
        from_id: "ID:000001",
        client_id: getUiClientId(),
        client_message_id: clientMessageId,
      };
      if (prepared.attachments.length && backendText === content) payload.attachments = prepared.attachments;
      if (channel) payload.channel = channel;
      if (String(channel || "").toUpperCase() === "VOICE" || channel === "语音识别") {
        window.bailongmaVoiceDiag?.("voice-message-post", {
          client_id: payload.client_id,
          client_message_id: clientMessageId,
          channel,
          text_length: backendText.length,
        });
      }
      const resp = await postTimedMessage(`${apiBase}/message`, payload, prepareStartedAt);
      if (!resp.ok) {
        let message = `HTTP ${resp.status}`;
        try {
          const body = await resp.json();
          message = body.error || body.message || message;
        } catch {}
        throw new Error(message);
      }
      const responseBody = await resp.json();
      if (String(channel || "").toUpperCase() === "VOICE" || channel === "语音识别") {
        window.bailongmaVoiceDiag?.("voice-message-accepted", {
          client_id: responseBody.client_id || payload.client_id,
          client_message_id: responseBody.client_message_id || clientMessageId,
          conversation_id: responseBody.conversation_id || 0,
        });
      }
      reconcileSentMessage(clientMessageId, responseBody.conversation_id || responseBody.conversationId);
    } catch (error) {
      clientRequestPerformance.failed({ client_message_id: clientMessageId });
      console.warn("[send]", error.message);
      addMsg("jarvis", t("shell.sendFailed"));
      openChat(true);
    } finally {
      pendingLocalSends.delete(pendingKey);
    }
  }

  chatArea.addEventListener("mouseenter", () => {
    if (closeTimer) { clearTimeout(closeTimer); closeTimer = null; }
    openChat();
  });
  chatArea.addEventListener("mouseleave", () => scheduleClose());
  chatPinButton?.addEventListener("click", () => setChatPinned(!chatPinned));
  msgInput.addEventListener("focus", () => {
    openChat();
    if (!inputLocked) msgInput.placeholder = defaultInputPlaceholder();
  });
  msgInput.addEventListener("blur", () => {
    compositionActive = false;
    if (!inputLocked) msgInput.placeholder = idlePlaceholder();
    if (!isTyping()) scheduleClose();
    // 延迟关闭，让命令项的 mousedown 先触发
    setTimeout(hideSlashMenu, 120);
  });
  msgInput.addEventListener("input", () => {
    autoGrowInput();
    updateSlashMenu();
    if (isTyping()) openChat();
    else if (!hasPendingJarvisMessage || pendingMessageDismissed) scheduleClose();
  });
  msgInput.addEventListener("paste", (event) => {
    const imageFiles = collectClipboardImageFiles(event);
    if (imageFiles.length) {
      addPastedImageFiles(imageFiles);
      openChat();
    }
  });
  msgInput.addEventListener("compositionstart", () => {
    compositionActive = true;
  });
  msgInput.addEventListener("compositionend", () => {
    compositionActive = false;
  });
  msgInput.addEventListener("keydown", event => {
    // 输入法中的 Enter/方向键用于确认或选择候选，不能触发发送或斜杠菜单。
    if (isImeComposing(event, compositionActive)) return;
    if (handleSlashKeydown(event)) return;
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      send();
    }
  });
  sendBtn.addEventListener("click", () => send());
  window.addEventListener("bailongma:space-ptt-change", () => {
    if (!inputLocked) msgInput.placeholder = idlePlaceholder();
  });

  // 初始未聚焦：显示语音输入提示
  if (!inputLocked) msgInput.placeholder = idlePlaceholder();

  // ── 斜杠命令 ────────────────────────────────────────────────
  // 输入框以 "/" 开头时弹出命令菜单。ASR/TTS/LLM 直接打开对应设置面板；
  // 视频生成无独立面板，预填一句配置请求由 Agent 引导。
  const slashMenu = document.getElementById("slash-menu");
  const SLASH_COMMANDS = [
    {
      cmd: "/llm", keys: ["llm", "模型", "model"],
      label: t("slash.llmLabel"), desc: t("slash.llmDescription"),
      run: () => openSettings?.("llm"),
    },
    {
      cmd: "/voice", keys: ["voice", "asr", "语音对话", "语音识别", "shibie"],
      label: t("slash.voiceLabel"), desc: t("slash.voiceDescription"),
      run: () => openSettings?.("voice"),
    },
    {
      cmd: "/tts", keys: ["tts", "语音合成", "hecheng"],
      label: t("slash.ttsLabel"), desc: t("slash.ttsDescription"),
      run: openVoiceTTS,
    },
    {
      cmd: "/video", keys: ["video", "视频", "视频生成", "seedance", "huoshan"],
      label: t("slash.videoLabel"), desc: t("slash.videoDescription"),
      run: prefillVideoConfig,
    },
    {
      cmd: "/help", keys: ["help", "帮助", "命令"],
      label: t("slash.helpLabel"), desc: t("slash.helpDescription"),
      run: showSlashHelp,
    },
  ];

  let slashItems = [];    // 当前过滤后的命令
  let slashActive = -1;   // 当前高亮索引

  function slashQuery() {
    const v = msgInput.value;
    if (!v.startsWith("/")) return null;
    return v.slice(1).trim().toLowerCase();
  }

  function filterSlash(q) {
    if (!q) return SLASH_COMMANDS.slice();
    return SLASH_COMMANDS.filter(c =>
      c.cmd.slice(1).startsWith(q) ||
      c.keys.some(k => k.toLowerCase().includes(q)) ||
      c.label.includes(q)
    );
  }

  function renderSlashMenu() {
    slashMenu.innerHTML = "";
    if (!slashItems.length) {
      const empty = document.createElement("div");
      empty.className = "slash-empty";
      empty.textContent = t("shell.noMatchingCommand");
      slashMenu.appendChild(empty);
      return;
    }
    slashItems.forEach((c, i) => {
      const item = document.createElement("div");
      item.className = "slash-item" + (i === slashActive ? " active" : "");
      item.setAttribute("role", "option");
      item.innerHTML =
        '<span class="slash-cmd"></span>' +
        '<span class="slash-text"><div class="slash-label"></div><div class="slash-desc"></div></span>';
      item.querySelector(".slash-cmd").textContent = c.cmd;
      item.querySelector(".slash-label").textContent = c.label;
      item.querySelector(".slash-desc").textContent = c.desc;
      // 用 mousedown 而非 click：抢在输入框 blur 之前执行，保留焦点
      item.addEventListener("mousedown", (e) => { e.preventDefault(); runSlash(c); });
      item.addEventListener("mouseenter", () => { slashActive = i; highlightSlash(); });
      slashMenu.appendChild(item);
    });
  }

  function highlightSlash() {
    Array.from(slashMenu.children).forEach((el, i) =>
      el.classList.toggle("active", i === slashActive));
  }

  function updateSlashMenu() {
    const q = slashQuery();
    if (q === null) { hideSlashMenu(); return; }
    slashItems = filterSlash(q);
    slashActive = slashItems.length ? 0 : -1;
    renderSlashMenu();
    slashMenu.hidden = false;
  }

  function hideSlashMenu() {
    slashMenu.hidden = true;
    slashItems = [];
    slashActive = -1;
  }

  function handleSlashKeydown(event) {
    if (slashMenu.hidden) return false;
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        if (slashItems.length) { slashActive = (slashActive + 1) % slashItems.length; highlightSlash(); }
        return true;
      case "ArrowUp":
        event.preventDefault();
        if (slashItems.length) { slashActive = (slashActive - 1 + slashItems.length) % slashItems.length; highlightSlash(); }
        return true;
      case "Tab":
      case "Enter":
        if (slashActive >= 0 && slashItems[slashActive]) {
          event.preventDefault();
          runSlash(slashItems[slashActive]);
          return true;
        }
        return false;
      case "Escape":
        event.preventDefault();
        hideSlashMenu();
        return true;
      default:
        return false;
    }
  }

  function runSlash(c) {
    hideSlashMenu();
    msgInput.value = "";   // 清掉已输入的 "/xxx"
    autoGrowInput();
    try { c.run(); } catch (e) { console.warn("[slash]", c.cmd, e); }
  }

  function openVoiceTTS() {
    openSettings?.("voice");
    setTimeout(() => {
      document.getElementById("settings-tts-section")
        ?.scrollIntoView({ behavior: "smooth", block: "start" });
    }, 80);
  }

  function prefillVideoConfig() {
    // 视频生成（火山方舟 Seedance）没有独立设置面板，靠对话引导配置
    msgInput.value = t("slash.videoPrompt");
    openChat();
    autoGrowInput();
    try { msgInput.focus(); } catch {}
  }

  function showSlashHelp() {
    const lines = SLASH_COMMANDS.map(c => `· \`${c.cmd}\` — ${c.label}：${c.desc}`).join("\n");
    addMsg("jarvis", `${t("slash.helpIntro")}\n\n${lines}`, { alert: false, pending: false });
    openChat();
  }

  document.addEventListener("pointerdown", event => {
    if (chatArea.contains(event.target)) return;
    if (chatPinned) return;
    if (hasPendingJarvisMessage && !isTyping()) {
      pendingMessageDismissed = true;
      closeChat();
      return;
    }
    if (!isTyping()) {
      if (closeTimer) {
        clearTimeout(closeTimer);
        closeTimer = null;
      }
      chatHistory.classList.remove("open");
    }
  });

  setChatPinned(readPinnedPreference(), { persist: false });

  function deleteLastUserMsg() {
    const msgs = chatMessages.querySelectorAll('.msg-user')
    if (!msgs.length) return
    const last = msgs[msgs.length - 1]
    last.style.transition = 'opacity 0.3s ease'
    last.style.opacity = '0'
    setTimeout(() => last.remove(), 300)
  }

  // ── 流式回复气泡 ───────────────────────────────────────────────
  // 后端 LLM 边生成边通过 stream_chunk 推 token；这里先建一个空的 jarvis 气泡，
  // 随 token 到达不断重渲染，等权威的 message 事件到达再 finalize 成最终干净全文。
  // 该气泡始终是最后一个 .msg-jarvis，所以打断 ✋（updateLastJarvisMsg）照常作用其上。
  function beginLiveJarvisMsg({ alert = true } = {}) {
    if (liveEl) finalizeLiveJarvisMsg(null);  // 兜底：上一轮孤儿气泡先定稿
    const shouldScrollToBottom = isNearChatBottom();
    const div = document.createElement("div");
    div.className = "msg msg-jarvis msg-live";
    const labelSpan = document.createElement("span");
    labelSpan.className = "msg-label";
    labelSpan.textContent = getAgentName();
    div.appendChild(labelSpan);
    div.appendChild(createMarkdownBody(""));
    chatMessages.appendChild(div);
    liveEl = div;
    hasPendingJarvisMessage = true;
    pendingMessageDismissed = false;
    if (alert) playJarvisAlert();
    openChat();
    scrollChatToBottomIfFollowing(shouldScrollToBottom);
  }

  function updateLiveJarvisMsg(text) {
    if (!liveEl) return;
    const shouldScrollToBottom = isNearChatBottom();
    const children = Array.from(liveEl.children);
    for (let i = 1; i < children.length; i++) children[i].remove();
    const body = createMarkdownBody(text);
    liveEl.appendChild(body);
    scrollChatToBottomIfFollowing(shouldScrollToBottom);
    return body;
  }

  // text 为字符串则替换为权威全文；为 null 仅去掉 live 标记（保留已流出的内容）
  function finalizeLiveJarvisMsg(text, options = {}) {
    if (!liveEl) return false;
    const shouldScrollToBottom = isNearChatBottom();
    if (typeof text === "string") {
      const labelText = getAgentName();
      if (!claimRenderedMessage({ messageId: options.messageId, role: "jarvis", text, label: labelText, source: options.source || "event" })) {
        liveEl.remove();
        liveEl = null;
        return false;
      }
      const normalizedId = normalizeMessageId(options.messageId);
      if (normalizedId) liveEl.dataset.messageId = normalizedId;
      const children = Array.from(liveEl.children);
      for (let i = 1; i < children.length; i++) children[i].remove();
      const body = createMarkdownBody(text);
      liveEl.appendChild(body);
      if (options.performance) clientRequestPerformance.textRendered(options.performance, body);
      if (normalizedId) addRetractButton(liveEl, normalizedId);
    }
    liveEl.classList.remove("msg-live");
    liveEl = null;
    scrollChatToBottomIfFollowing(shouldScrollToBottom);
    return true;
  }

  function hasLiveJarvisMsg() { return !!liveEl; }

  function updateLastJarvisMsg(newText) {
    const msgs = chatMessages.querySelectorAll('.msg-jarvis');
    if (!msgs.length) return;
    const shouldScrollToBottom = isNearChatBottom();
    const last = msgs[msgs.length - 1];
    // Remove the original markdown body (all child nodes after the label span)
    const children = Array.from(last.children);
    for (let i = 1; i < children.length; i++) children[i].remove();
    last.appendChild(createMarkdownBody(newText));
    scrollChatToBottomIfFollowing(shouldScrollToBottom);
  }

  return {
    addMsg,
    deleteLastUserMsg,
    updateLastJarvisMsg,
    beginLiveJarvisMsg,
    updateLiveJarvisMsg,
    finalizeLiveJarvisMsg,
    hasLiveJarvisMsg,
    applyActivationWarmupLock,
    isComposerLocked: () => inputLocked,
    isTyping,
    openChat,
    restoreChatHistory,
    reconcileSentMessage,
    reconcileResourceMessage,
    markResourceMessagesConsumed,
    markMessageRetracted,
    send,
    unlockAudioOnFirstGesture,
  };
}
