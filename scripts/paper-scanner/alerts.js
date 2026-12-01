import { numOrNull, round } from './util.js';

// Return true when value is a plain non-null non-array object.
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Return true when value is a non-empty trimmed string.
function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

// Push an error unless value is a finite number inside the given bounds.
function checkNumber(errors, path, value, options = {}) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    errors.push(`${path} must be a finite number`);
    return;
  }
  const { min = null, max = null, exclusiveMin = null } = options;
  if (exclusiveMin !== null && value <= exclusiveMin) errors.push(`${path} must be greater than ${exclusiveMin}`);
  if (min !== null && value < min) errors.push(`${path} must be at least ${min}`);
  if (max !== null && value > max) errors.push(`${path} must be at most ${max}`);
}

// Push an error unless value is a boolean.
function checkBoolean(errors, path, value) {
  if (typeof value !== 'boolean') errors.push(`${path} must be a boolean`);
}

// Return the plain object at path, or push an error and return null.
function checkObject(errors, path, value) {
  if (!isPlainObject(value)) {
    errors.push(`${path} must be an object`);
    return null;
  }
  return value;
}

// Create an empty alert memory object.
export function createAlertMemory() {
  return {
    lastEmittedAtMs: {},
    lastValue: {},
    lastAppendFailures: 0,
    lastUnknownDexIdCount: 0,
  };
}

// Validate the alerts.json threshold object and collect every error.
export function validateThresholds(obj) {
  const errors = [];
  if (!isPlainObject(obj)) {
    errors.push('thresholds must be an object');
    return { ok: false, errors };
  }

  const api = checkObject(errors, 'api_failure_rate', obj.api_failure_rate);
  if (api !== null) {
    // The caller supplies 15-minute figures (apiRequests15m/apiFailures15m).
    checkNumber(errors, 'api_failure_rate.windowMinutes', api.windowMinutes, { exclusiveMin: 0 });
    checkNumber(errors, 'api_failure_rate.maxFailurePercent', api.maxFailurePercent, { min: 0, max: 100 });
    checkNumber(errors, 'api_failure_rate.minRequests', api.minRequests, { min: 0 });
  }

  const append = checkObject(errors, 'append_failures', obj.append_failures);
  if (append !== null) checkBoolean(errors, 'append_failures.alertOnAnyNew', append.alertOnAnyNew);

  const feed = checkObject(errors, 'feed_stalled', obj.feed_stalled);
  if (feed !== null) {
    checkNumber(errors, 'feed_stalled.maxMinutesWithoutNewTokens', feed.maxMinutesWithoutNewTokens, { exclusiveMin: 0 });
  }

  const missing = checkObject(errors, 'missing_data_rate', obj.missing_data_rate);
  if (missing !== null) {
    checkNumber(errors, 'missing_data_rate.minEvaluations', missing.minEvaluations, { min: 0 });
    checkNumber(errors, 'missing_data_rate.maxPercent', missing.maxPercent, { min: 0, max: 100 });
  }

  const unknown = checkObject(errors, 'unknown_dex_id', obj.unknown_dex_id);
  if (unknown !== null) checkBoolean(errors, 'unknown_dex_id.alertOnAnyNew', unknown.alertOnAnyNew);

  const sol = checkObject(errors, 'sol_move', obj.sol_move);
  if (sol !== null) {
    checkNumber(errors, 'sol_move.oneHourPercent', sol.oneHourPercent, { exclusiveMin: 0 });
    checkNumber(errors, 'sol_move.oneDayPercent', sol.oneDayPercent, { exclusiveMin: 0 });
  }

  checkNumber(errors, 'repeatSuppressionMinutes', obj.repeatSuppressionMinutes, { min: 0 });
  checkNumber(errors, 'outboxWindowMinutes', obj.outboxWindowMinutes, { exclusiveMin: 0 });

  return { ok: errors.length === 0, errors };
}

// Return the value used when comparing whether an alert got worse.
function worseningValue(type, value) {
  return type === 'sol_move' ? Math.abs(value) : value;
}

// Return true when value is strictly worse than the last emitted value for type.
function isWorse(type, value, lastValue) {
  const prior = numOrNull(lastValue);
  if (prior === null) return true;
  return worseningValue(type, value) > worseningValue(type, prior);
}

// Evaluate the six A3 conditions and return new events plus a new memory object.
export function evaluateAlerts(input, thresholds, memory) {
  const source = isPlainObject(input) ? input : {};
  const priorMemory = isPlainObject(memory) ? memory : createAlertMemory();
  const nextMemory = {
    lastEmittedAtMs: isPlainObject(priorMemory.lastEmittedAtMs) ? { ...priorMemory.lastEmittedAtMs } : {},
    lastValue: isPlainObject(priorMemory.lastValue) ? { ...priorMemory.lastValue } : {},
    lastAppendFailures: numOrNull(priorMemory.lastAppendFailures) ?? 0,
    lastUnknownDexIdCount: numOrNull(priorMemory.lastUnknownDexIdCount) ?? 0,
  };

  const validation = validateThresholds(thresholds);
  if (!validation.ok) return { events: [], memory: nextMemory };

  const nowMs = numOrNull(source.nowMs);
  const nowIso = isNonEmptyString(source.nowIso) ? source.nowIso : null;
  if (nowMs === null || nowIso === null) return { events: [], memory: nextMemory };

  const th = thresholds;
  const candidates = [];

  const requests = numOrNull(source.apiRequests15m);
  const failures = numOrNull(source.apiFailures15m);
  if (
    requests !== null &&
    failures !== null &&
    requests >= th.api_failure_rate.minRequests &&
    requests > 0
  ) {
    const failurePercent = (failures / requests) * 100;
    if (failurePercent > th.api_failure_rate.maxFailurePercent) {
      candidates.push({
        type: 'api_failure_rate',
        severity: 'warn',
        detail: 'rate_above_threshold',
        value: round(failurePercent, 2),
        threshold: th.api_failure_rate.maxFailurePercent,
      });
    }
  }

  const appendFailures = numOrNull(source.appendFailures);
  if (th.append_failures.alertOnAnyNew && appendFailures !== null && appendFailures > nextMemory.lastAppendFailures) {
    candidates.push({
      type: 'append_failures',
      severity: 'critical',
      detail: 'new_append_failures',
      value: appendFailures,
      threshold: nextMemory.lastAppendFailures,
    });
  }
  if (appendFailures !== null) nextMemory.lastAppendFailures = appendFailures;

  const lastNewTokenAtMs = numOrNull(source.lastNewTokenAtMs);
  const runStartedAtMs = numOrNull(source.runStartedAtMs);
  const stallBaseMs = lastNewTokenAtMs !== null ? lastNewTokenAtMs : runStartedAtMs;
  if (stallBaseMs !== null) {
    const minutesWithoutNewTokens = (nowMs - stallBaseMs) / 60000;
    if (minutesWithoutNewTokens > th.feed_stalled.maxMinutesWithoutNewTokens) {
      candidates.push({
        type: 'feed_stalled',
        severity: 'warn',
        detail: 'no_new_tokens',
        value: round(minutesWithoutNewTokens, 2),
        threshold: th.feed_stalled.maxMinutesWithoutNewTokens,
      });
    }
  }

  const candidateEvaluations = numOrNull(source.candidateEvaluations);
  const candidateEvaluationsMissingData = numOrNull(source.candidateEvaluationsMissingData);
  if (
    candidateEvaluations !== null &&
    candidateEvaluationsMissingData !== null &&
    candidateEvaluations >= th.missing_data_rate.minEvaluations &&
    candidateEvaluations > 0
  ) {
    const missingPercent = (candidateEvaluationsMissingData / candidateEvaluations) * 100;
    if (missingPercent > th.missing_data_rate.maxPercent) {
      candidates.push({
        type: 'missing_data_rate',
        severity: 'warn',
        detail: 'rate_above_threshold',
        value: round(missingPercent, 2),
        threshold: th.missing_data_rate.maxPercent,
      });
    }
  }

  const unknownDexIdCount = numOrNull(source.unknownDexIdCount);
  if (th.unknown_dex_id.alertOnAnyNew && unknownDexIdCount !== null && unknownDexIdCount > nextMemory.lastUnknownDexIdCount) {
    candidates.push({
      type: 'unknown_dex_id',
      severity: 'info',
      detail: 'new_unknown_dex_id',
      value: unknownDexIdCount,
      threshold: nextMemory.lastUnknownDexIdCount,
    });
  }
  if (unknownDexIdCount !== null) nextMemory.lastUnknownDexIdCount = unknownDexIdCount;

  const solChange1hPct = numOrNull(source.solChange1hPct);
  const solChange24hPct = numOrNull(source.solChange24hPct);
  let solPick = null;
  if (solChange1hPct !== null && Math.abs(solChange1hPct) >= th.sol_move.oneHourPercent) {
    solPick = {
      value: solChange1hPct,
      threshold: th.sol_move.oneHourPercent,
      score: Math.abs(solChange1hPct) / th.sol_move.oneHourPercent,
    };
  }
  if (solChange24hPct !== null && Math.abs(solChange24hPct) >= th.sol_move.oneDayPercent) {
    const score = Math.abs(solChange24hPct) / th.sol_move.oneDayPercent;
    if (solPick === null || score > solPick.score) {
      solPick = {
        value: solChange24hPct,
        threshold: th.sol_move.oneDayPercent,
        score,
      };
    }
  }
  if (solPick !== null) {
    candidates.push({
      type: 'sol_move',
      severity: 'info',
      detail: 'absolute_change_above_threshold',
      value: round(solPick.value, 2),
      threshold: solPick.threshold,
    });
  }

  const events = [];
  const repeatSuppressionMs = th.repeatSuppressionMinutes * 60000;
  for (const candidate of candidates) {
    const lastEmittedAtMs = numOrNull(nextMemory.lastEmittedAtMs[candidate.type]);
    const withinSuppressionWindow = lastEmittedAtMs !== null && nowMs - lastEmittedAtMs < repeatSuppressionMs;
    if (withinSuppressionWindow && !isWorse(candidate.type, candidate.value, nextMemory.lastValue[candidate.type])) {
      continue;
    }
    events.push({
      ts: nowIso,
      type: candidate.type,
      severity: candidate.severity,
      detail: candidate.detail,
      value: candidate.value,
      threshold: candidate.threshold,
    });
    nextMemory.lastEmittedAtMs[candidate.type] = nowMs;
    nextMemory.lastValue[candidate.type] = candidate.value;
  }

  return { events, memory: nextMemory };
}

// Render the outbox text for events inside the given window back from nowMs.
export function renderOutbox(events, nowMs, windowMinutes) {
  if (!Array.isArray(events) || events.length === 0) return 'NONE';
  const now = numOrNull(nowMs);
  const window = numOrNull(windowMinutes);
  if (now === null || window === null) return 'NONE';

  const cutoffMs = now - window * 60000;
  const lines = [];
  for (const event of events) {
    if (!isPlainObject(event) || !isNonEmptyString(event.ts)) continue;
    const eventAtMs = Date.parse(event.ts);
    if (!Number.isFinite(eventAtMs)) continue;
    if (eventAtMs < cutoffMs || eventAtMs > now) continue;
    lines.push(`${event.ts} | ${event.type} | ${event.severity} | ${event.value} | ${event.threshold}`);
  }
  return lines.length > 0 ? lines.join('\n') : 'NONE';
}
