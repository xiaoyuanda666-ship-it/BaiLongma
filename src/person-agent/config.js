// Person Agent mode switch.
//
// Phase 3 ships with the confirmation gate enabled by default so any
// `send_message` aimed outside the current conversation must become a draft.
// Deployments can opt out with config.json `personAgent.enabled: false` or the
// `BAILONGMA_PERSON_AGENT=off` environment override.

import { config } from '../config.js'

const TRUE_VALUES = new Set(['1', 'true', 'on', 'yes'])
const FALSE_VALUES = new Set(['0', 'false', 'off', 'no'])

export function isPersonAgentModeEnabled() {
  const raw = String(process.env.BAILONGMA_PERSON_AGENT ?? '').trim().toLowerCase()
  if (TRUE_VALUES.has(raw)) return true
  if (FALSE_VALUES.has(raw)) return false
  return config.personAgent?.enabled !== false
}

// Phase 4: whitelisted auto-send is a separate, default-off switch. It only
// takes effect for autonomous turns; interactive sends still need either the
// current conversation target or an explicit draft confirmation.
export function isPersonAgentAutoSendEnabled() {
  const raw = String(process.env.BAILONGMA_PERSON_AGENT_AUTO_SEND ?? '').trim().toLowerCase()
  if (TRUE_VALUES.has(raw)) return true
  if (FALSE_VALUES.has(raw)) return false
  return config.personAgent?.autoSend?.enabled === true
}
