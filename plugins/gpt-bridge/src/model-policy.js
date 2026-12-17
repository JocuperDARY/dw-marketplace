export const SANDBOX_BY_MODE = Object.freeze({
  ro: 'read-only',
  rw: 'workspace-write',
  full: 'danger-full-access',
});

export const RETIRED_MODEL_IDS = Object.freeze([
  'gpt-5.5',
  'gpt-5.6',
  'gpt-6-luna',
  'gpt-6-sol',
  'gpt-6.1-sol',
  'gpt-6-astra',
]);

export const REASONING_EFFORTS = Object.freeze([
  'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent',
]);

const MODE_ALIASES = Object.freeze({
  ro: 'ro',
  'read-only': 'ro',
  readonly: 'ro',
  strict: 'ro',
  rw: 'rw',
  'workspace-write': 'rw',
  workspace: 'rw',
  full: 'full',
  'danger-full-access': 'full',
  yolo: 'full',
});

export const TURN_SANDBOX_POLICY_BY_MODE = Object.freeze({
  ro: Object.freeze({ type: 'readOnly' }),
  rw: Object.freeze({ type: 'workspaceWrite' }),
  full: Object.freeze({ type: 'dangerFullAccess' }),
});

/**
 * Normalize sandbox mode names and aliases to canonical `ro` | `rw` | `full`.
 * @param {string} rawMode
 * @returns {'ro' | 'rw' | 'full' | null}
 */
export function normalizeMode(rawMode) {
  if (typeof rawMode !== 'string') return null;
  const key = rawMode.trim();
  if (Object.hasOwn(MODE_ALIASES, key)) return MODE_ALIASES[key];
  const lower = key.toLowerCase();
  return Object.hasOwn(MODE_ALIASES, lower) ? MODE_ALIASES[lower] : null;
}

/**
 * Convert a Codex `SandboxMode` string or `SandboxPolicy` object to `'ro' | 'rw' | 'full'`.
 * @param {string | { type?: string } | null | undefined} sandboxField
 * @returns {'ro' | 'rw' | 'full' | null}
 */
export function sandboxPolicyToMode(sandboxField) {
  if (!sandboxField) return null;
  if (typeof sandboxField === 'string') {
    return normalizeMode(sandboxField);
  }
  if (typeof sandboxField === 'object' && typeof sandboxField.type === 'string') {
    switch (sandboxField.type) {
      case 'readOnly':
      case 'read-only':
        return 'ro';
      case 'workspaceWrite':
      case 'workspace-write':
        return 'rw';
      case 'dangerFullAccess':
      case 'danger-full-access':
        return 'full';
      default:
        return null;
    }
  }
  return null;
}

const MODEL_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const EFFORT_REGEX = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;
const THREAD_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;

/**
 * Return profile presets using environment overrides when configured.
 * @param {NodeJS.ProcessEnv} [env]
 */
export function getProfiles(env = process.env) {
  return {
    fast: {
      model: env.GPT_BRIDGE_FAST_MODEL || 'gpt-6.1-terra',
      reasoningEffort: env.GPT_BRIDGE_FAST_EFFORT || 'low',
      sandbox: 'ro',
      description: `Fast, economical triage & lightweight checks (${env.GPT_BRIDGE_FAST_MODEL || 'gpt-6.1-terra'})`,
    },
    balanced: {
      model: env.GPT_BRIDGE_BALANCED_MODEL || 'gpt-6.2-sol',
      reasoningEffort: env.GPT_BRIDGE_BALANCED_EFFORT || 'medium',
      sandbox: 'rw',
      description: `Balanced coding, diagnosis & review default (${env.GPT_BRIDGE_BALANCED_MODEL || 'gpt-6.2-sol'})`,
    },
    max: {
      model: env.GPT_BRIDGE_MAX_MODEL || 'gpt-6.2-astra',
      reasoningEffort: env.GPT_BRIDGE_MAX_EFFORT || 'high',
      sandbox: 'rw',
      description: `Deepest reasoning & complex architecture analysis (${env.GPT_BRIDGE_MAX_MODEL || 'gpt-6.2-astra'})`,
    },
  };
}

export const PROFILES = Object.freeze(getProfiles(process.env));

/**
 * Validate reasoning effort syntax before I/O.
 * @param {string} rawEffort
 * @returns {{ ok: true, effort: string } | { ok: false, errorCode: string, error: string }}
 */
export function validateEffortSyntax(rawEffort) {
  if (typeof rawEffort !== 'string') {
    return {
      ok: false,
      errorCode: 'INVALID_REASONING_EFFORT',
      error: 'reasoningEffort must be a string.',
    };
  }
  const trimmed = rawEffort.trim();
  if (!trimmed || rawEffort !== trimmed || !EFFORT_REGEX.test(trimmed)) {
    return {
      ok: false,
      errorCode: 'INVALID_REASONING_EFFORT',
      error: `Unsupported reasoningEffort "${rawEffort}": expected a non-empty identifier without outer whitespace.`,
    };
  }
  return { ok: true, effort: trimmed.toLowerCase() };
}

/**
 * Validate persisted Codex threadId syntax before I/O or CLI invocation.
 * @param {string} rawThreadId
 * @returns {{ ok: true, threadId: string } | { ok: false, errorCode: string, error: string }}
 */
export function validateThreadId(rawThreadId) {
  if (typeof rawThreadId !== 'string') {
    return {
      ok: false,
      errorCode: 'INVALID_THREAD_ID',
      error: 'threadId must be a non-empty string.',
    };
  }
  const trimmed = rawThreadId.trim();
  if (!trimmed || rawThreadId.includes('\0') || trimmed.startsWith('-') || !THREAD_ID_REGEX.test(trimmed)) {
    return {
      ok: false,
      errorCode: 'INVALID_THREAD_ID',
      error: `Invalid threadId "${rawThreadId}".`,
    };
  }
  return { ok: true, threadId: trimmed };
}

/**
 * Validate Codex turnId syntax before I/O.
 * @param {string} rawTurnId
 * @param {string} [label]
 * @returns {{ ok: true, turnId: string } | { ok: false, errorCode: string, error: string }}
 */
export function validateTurnId(rawTurnId, label = 'turnId') {
  if (typeof rawTurnId !== 'string') {
    return {
      ok: false,
      errorCode: 'INVALID_TURN_ID',
      error: `${label} must be a non-empty string.`,
    };
  }
  const trimmed = rawTurnId.trim();
  if (!trimmed || rawTurnId.includes('\0') || trimmed.startsWith('-') || !THREAD_ID_REGEX.test(trimmed)) {
    return {
      ok: false,
      errorCode: 'INVALID_TURN_ID',
      error: `Invalid ${label} "${rawTurnId}".`,
    };
  }
  return { ok: true, turnId: trimmed };
}

/**
 * Validate raw model syntax so CLI flags, whitespace, or control chars fail before I/O.
 * @param {string} modelId
 * @returns {{ ok: true, model: string } | { ok: false, errorCode: string, error: string }}
 */
export function validateModelSyntax(modelId) {
  if (typeof modelId !== 'string') {
    return { ok: false, errorCode: 'INVALID_MODEL_ID', error: 'model must be a string.' };
  }
  if (modelId !== modelId.trim() || !MODEL_ID_REGEX.test(modelId)) {
    return {
      ok: false,
      errorCode: 'INVALID_MODEL_ID',
      error: `Unsupported model ID "${modelId}": expected a non-empty identifier without whitespace or leading dashes.`,
    };
  }
  return { ok: true, model: modelId };
}

/**
 * Return true if `modelId` matches any retired GPT model ID or variant unless `GPT_BRIDGE_ALLOW_RETIRED=1`.
 * @param {string} modelId
 * @param {NodeJS.ProcessEnv} [env]
 */
export function isRetiredModel(modelId, env = process.env) {
  if (env.GPT_BRIDGE_ALLOW_RETIRED === '1') {
    return false;
  }
  const normalized = String(modelId || '').trim().toLowerCase();
  return RETIRED_MODEL_IDS.some(
    (retired) => normalized === retired || normalized.startsWith(`${retired}-`),
  );
}

/**
 * Filter a live `model/list` array according to visibility and retirement rules.
 * @param {Array<Record<string, any>>} models
 * @param {{ includeHidden?: boolean, includeRetired?: boolean, env?: NodeJS.ProcessEnv }} [options]
 */
export function filterModels(models, { includeHidden = false, includeRetired = false, env = process.env } = {}) {
  if (!Array.isArray(models)) return [];
  return models.filter((entry) => {
    const id = entry?.model || entry?.id;
    if (!id) return false;
    if (!includeHidden && entry.hidden === true) return false;
    if (!includeRetired && isRetiredModel(id, env)) return false;
    return true;
  });
}

function getSupportedEfforts(modelMeta) {
  if (!modelMeta || !Array.isArray(modelMeta.supportedReasoningEfforts)) {
    return [];
  }
  return modelMeta.supportedReasoningEfforts
    .map((item) => (typeof item === 'string' ? item : item?.reasoningEffort))
    .filter(Boolean);
}

function pickBestEffort(desiredEffort, supportedEfforts, fallbackDefault) {
  if (!supportedEfforts.length) {
    return desiredEffort;
  }
  if (desiredEffort && supportedEfforts.includes(desiredEffort)) {
    return desiredEffort;
  }
  if (fallbackDefault && supportedEfforts.includes(fallbackDefault)) {
    return fallbackDefault;
  }
  const preferenceOrder = ['medium', 'low', 'high', 'xhigh', 'max', 'ultra', 'persistent', 'minimal', 'none'];
  for (const candidate of preferenceOrder) {
    if (supportedEfforts.includes(candidate)) {
      return candidate;
    }
  }
  return supportedEfforts[0];
}

/**
 * Resolve model, sandbox mode, and reasoning effort for either legacy `gpt` or `app-server` agents.
 * Checks syntax and retired-model rules synchronously before any I/O, and validates against `liveModels` when provided.
 */
export function selectModelAndEffort({
  model,
  profile = 'balanced',
  reasoningEffort,
  mode,
  liveModels = null,
  strictEffortWhenUnverified = true,
  env = process.env,
} = {}) {
  const profiles = getProfiles(env);
  if (profile && !profiles[profile]) {
    return {
      ok: false,
      errorCode: 'INVALID_PROFILE',
      error: `Unknown profile "${profile}". Supported profiles: ${Object.keys(profiles).join(', ')}.`,
    };
  }

  const preset = profiles[profile || 'balanced'];
  const effectiveMode = mode !== undefined && mode !== null
    ? normalizeMode(mode)
    : (preset.sandbox || 'rw');
  if (!effectiveMode || !SANDBOX_BY_MODE[effectiveMode]) {
    return {
      ok: false,
      errorCode: 'INVALID_MODE',
      error: `Unknown mode "${mode}". Supported modes: ${Object.keys(SANDBOX_BY_MODE).join(', ')}.`,
    };
  }

  let chosenModel = model !== undefined && model !== null ? String(model) : preset.model;
  const syntaxCheck = validateModelSyntax(chosenModel);
  if (!syntaxCheck.ok) {
    return syntaxCheck;
  }

  if (isRetiredModel(chosenModel, env)) {
    return {
      ok: false,
      errorCode: 'RETIRED_MODEL',
      error: `Unsupported model ID "${chosenModel}": retired model IDs (${RETIRED_MODEL_IDS.join(', ')}) are blocked unless GPT_BRIDGE_ALLOW_RETIRED=1.`,
    };
  }

  let matchedMeta = null;
  if (Array.isArray(liveModels) && liveModels.length > 0) {
    const visibleModels = filterModels(liveModels, {
      includeHidden: false,
      includeRetired: env.GPT_BRIDGE_ALLOW_RETIRED === '1',
      env,
    });
    matchedMeta = visibleModels.find((m) => m.model === chosenModel || m.id === chosenModel) || null;

    if (!matchedMeta && model !== undefined && model !== null) {
      const hiddenMatch = liveModels.find((m) => m.model === chosenModel || m.id === chosenModel);
      if (hiddenMatch && isRetiredModel(chosenModel, env)) {
        return {
          ok: false,
          errorCode: 'RETIRED_MODEL',
          error: `Unsupported model ID "${chosenModel}": retired model.`,
        };
      }
      if (!hiddenMatch) {
        return {
          ok: false,
          errorCode: 'MODEL_UNAVAILABLE',
          error: `Model "${chosenModel}" is not in the live codex app-server model catalog. Available models: ${visibleModels.map((m) => m.model || m.id).join(', ')}.`,
        };
      }
      matchedMeta = hiddenMatch;
    }

    if (!matchedMeta && (model === undefined || model === null)) {
      const defaultEntry = visibleModels.find((m) => m.isDefault) || visibleModels[0];
      if (defaultEntry) {
        matchedMeta = defaultEntry;
        chosenModel = defaultEntry.model || defaultEntry.id;
      }
    }
  }

  let chosenEffort = preset.reasoningEffort;
  if (reasoningEffort !== undefined && reasoningEffort !== null) {
    const effortSyntax = validateEffortSyntax(reasoningEffort);
    if (!effortSyntax.ok) {
      return effortSyntax;
    }
    const normalizedEffort = effortSyntax.effort;
    const supported = getSupportedEfforts(matchedMeta);
    if (supported.length > 0) {
      if (!supported.includes(normalizedEffort)) {
        return {
          ok: false,
          errorCode: 'UNSUPPORTED_REASONING_EFFORT',
          error: `Model "${chosenModel}" does not support reasoningEffort "${normalizedEffort}". Supported values: ${supported.join(', ')}.`,
        };
      }
    } else if (strictEffortWhenUnverified && !REASONING_EFFORTS.includes(normalizedEffort)) {
      return {
        ok: false,
        errorCode: 'INVALID_REASONING_EFFORT',
        error: `Unsupported reasoningEffort "${reasoningEffort}". Supported values: ${REASONING_EFFORTS.join(', ')}.`,
      };
    }
    chosenEffort = normalizedEffort;
  } else if (matchedMeta) {
    const supported = getSupportedEfforts(matchedMeta);
    chosenEffort = pickBestEffort(preset.reasoningEffort, supported, matchedMeta.defaultReasoningEffort);
  }

  return {
    ok: true,
    model: chosenModel,
    profile: profile || 'balanced',
    mode: effectiveMode,
    sandbox: SANDBOX_BY_MODE[effectiveMode],
    reasoningEffort: chosenEffort,
    modelMeta: matchedMeta,
    modelCatalogSource: Array.isArray(liveModels) && liveModels.length > 0 ? 'live-app-server' : 'preset-unverified',
  };
}
