// Person Agent schema group — Phase 2/3: manage_person / log_commitment / draft_message.
//
// None of these tools sends messages. Descriptions state that explicitly so the
// model does not treat logging or drafting as permission to contact anyone.
// Only an explicit user confirmation in the Brain UI can deliver a draft.
export const personAgentSchemas = {
  manage_person: {
    type: 'function',
    function: {
      name: 'manage_person',
      description: 'Maintain relationship records for people the user actually knows (family, friends, colleagues, clients). Use it when the user introduces someone, corrects a relationship detail, or asks you to remember how often they want to keep in touch. This only writes local records; it never messages anyone.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['list', 'get', 'upsert', 'bind_channel', 'touch', 'mark_nudged'],
            description: 'list shows known people; get shows one; upsert creates or updates; bind_channel links a chat identity to a person; touch records that real contact happened; mark_nudged records that the user has already been told this relationship is overdue.',
          },
          person_id: {
            type: 'string',
            description: 'Stable id such as "person:mother" or "person:client-acme". Required for get, upsert, bind_channel, touch and mark_nudged.',
          },
          display_name: {
            type: 'string',
            description: 'How the user refers to this person, e.g. "妈妈" or "张经理".',
          },
          kind: {
            type: 'string',
            enum: ['self', 'family', 'friend', 'colleague', 'client', 'contact'],
            description: 'Relationship category. Defaults to contact.',
          },
          relationship: {
            type: 'string',
            description: 'Free-text relationship detail, e.g. "母亲，住杭州" or "主要客户，只看季度报表".',
          },
          cadence_days: {
            type: 'integer',
            minimum: 0,
            description: 'How many days may pass without contact before this relationship counts as overdue. 0 means never nudge.',
          },
          notes: {
            type: 'string',
            description: 'Anything else worth remembering about this person.',
          },
          status: {
            type: 'string',
            enum: ['active', 'muted', 'archived'],
            description: 'Only active people are checked for cadence. Use muted to pause reminders without deleting the record.',
          },
          channel: {
            type: 'string',
            description: 'For bind_channel or upsert-with-binding: WECHAT, FEISHU, DISCORD, WECOM or TUI. Raw labels such as WECHAT_CLAWBOT are normalized to their public form.',
          },
          external_id: {
            type: 'string',
            description: 'For bind_channel: the raw channel identity, e.g. wechat:clawbot:abc123. Must be supplied together with channel.',
          },
          channel_label: {
            type: 'string',
            description: 'Optional human label for the binding, e.g. "微信".',
          },
          rebind: {
            type: 'boolean',
            description: 'Set true only to deliberately move a channel identity that is already bound to a different person. Without it, the binding is refused.',
          },
        },
        required: ['action'],
      },
    },
  },

  log_commitment: {
    type: 'function',
    function: {
      name: 'log_commitment',
      description: 'Record a promise made to a specific person, optionally with a deadline, so it can be surfaced later. Use it when you or the user commit to sending, delivering or following up on something for that person. This writes a local record only; it does not send anything and does not schedule a message by itself.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['log', 'list', 'close'],
            description: 'log records a new promise (default); list shows open promises; close marks one done or cancelled.',
          },
          person_id: {
            type: 'string',
            description: 'For log: the person the promise was made to, e.g. "person:client-acme". The person must already exist.',
          },
          text: {
            type: 'string',
            description: 'For log: what was promised, in plain words, e.g. "把接口文档发给他".',
          },
          due_at: {
            type: 'string',
            description: 'For log: optional deadline as an absolute ISO 8601 timestamp, e.g. 2026-04-21T18:00:00+08:00. Omit when the promise has no date.',
          },
          channel: {
            type: 'string',
            description: 'For log: the channel the promise concerns, if known (WECHAT / FEISHU / DISCORD / TUI).',
          },
          commitment_id: {
            type: 'string',
            description: 'For close: the commitment id returned by log or list.',
          },
          status: {
            type: 'string',
            enum: ['done', 'cancelled'],
            description: 'For close only. Defaults to done.',
          },
        },
        required: ['action'],
      },
    },
  },

  draft_message: {
    type: 'function',
    function: {
      name: 'draft_message',
      description: 'Create, list, or cancel outbound message drafts for the user to review in the Brain UI pending-confirmation area. Use it when the user asks you to prepare a message to someone else, or when send_message returns confirmation_required. A draft is only stored locally; it NEVER sends anything and does not schedule delivery. Only the user clicking Confirm in the Brain UI moves a draft through the existing send_message delivery chain.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['create', 'list', 'cancel'],
            description: 'create saves a pending draft (default); list shows pending drafts; cancel cancels a pending draft. There is no send/confirm action.',
          },
          target_id: {
            type: 'string',
            description: 'For create: recipient id such as "ID:000001" or a bound external identity such as "wechat:clawbot:abc123". Optional when person_id has one bound channel (or channel selects one).',
          },
          person_id: {
            type: 'string',
            description: 'For create: optional known person id such as "person:client-acme". When target_id is omitted, the target is taken from this person\'s channel binding.',
          },
          content: {
            type: 'string',
            description: 'For create: the exact message text to show in the user\'s pending-confirmation area.',
          },
          channel: {
            type: 'string',
            description: 'For create: optional preferred channel (WECHAT / FEISHU / DISCORD / WECOM / TUI); AUTO is allowed.',
          },
          draft_id: {
            type: 'string',
            description: 'For cancel: the draft id returned by create or list.',
          },
        },
        required: ['action'],
      },
    },
  },
}