// log — structured logging (task-20): JSON lines on stdout, one record per
// line, with a level and a category so a log reader can filter without grep
// archaeology. The daemon's human-readable boot banner stays on stdout too;
// structured records are additional lines, not a replacement.
//
// Levels: error < warn < info < debug (default info). Categories name the
// subsystem that spoke: boot, gate, seek, verify, tag, ws, error (and any
// other free-form tag a call site earns). Error records carry the stack when
// an Error object is supplied — a crash without a stack is a rumor.
export const LEVELS = Object.freeze({ error: 0, warn: 1, info: 2, debug: 3 });

/**
 * @param {{level?: keyof typeof LEVELS, stream?: {write: (s: string) => void}}} opts
 *   stream defaults to process.stdout; tests inject a capture buffer.
 */
export function createLogger({ level = 'info', stream = process.stdout } = {}) {
  if (!Object.hasOwn(LEVELS, level)) {
    throw new Error(`unknown log level "${level}" (known: ${Object.keys(LEVELS).join(', ')})`);
  }
  const threshold = LEVELS[level];
  const write = (lvl, category, message, fields) => {
    if (LEVELS[lvl] > threshold) return;
    const rec = { ts: new Date().toISOString(), level: lvl, category, message };
    if (fields && typeof fields === 'object') {
      for (const [k, v] of Object.entries(fields)) {
        if (v === undefined) continue;
        rec[k] = v instanceof Error ? { message: v.message, stack: v.stack ?? null } : v;
      }
    }
    stream.write(JSON.stringify(rec) + '\n');
  };
  return {
    level,
    error: (category, message, fields) => write('error', category, message, fields),
    warn: (category, message, fields) => write('warn', category, message, fields),
    info: (category, message, fields) => write('info', category, message, fields),
    debug: (category, message, fields) => write('debug', category, message, fields),
  };
}

/** A logger that discards everything: the default when logging is not wired. */
export const NOOP_LOGGER = Object.freeze({
  level: 'off',
  error: () => {},
  warn: () => {},
  info: () => {},
  debug: () => {},
});