// settings-store — configuration profiles: load/save, one authoritative file.
//
// The settings file is a snapshot (not event-sourced): the event-store owns
// the append-only history of settings-changed records (R-43); this module
// owns the current configuration read at startup and written on change.
// Writes are atomic (tmp + rename) so a crash never leaves a half file.
//
// Shape follows architecture §5 "Settings profile". Validation at the trust
// boundary (file read from disk): a malformed file fails loudly at load —
// never falls back to a silent default.
import { promises as fs } from 'node:fs';
import path from 'node:path';

/** Default settings profile (architecture §5). Values per plan R-19/R-21/R-22. */
export const DEFAULT_SETTINGS = Object.freeze({
  decks: [],                    // roster: [{uniqueId, name, host, ethPort, restPort}]
  eventId: null,                // event-scoped persistence id (R-43); required in armed mode
  tcMasterDeckId: null,         // uniqueId of the TC master (R-07)
  fileListReferenceDeckId: null, // defaults to master (plan §4.4)
  tagLabels: ['', '', '', '', '', ''], // six programmable labels (R-19)
  preRollSec: 3,                // tag-click lands at tag − preRollSec (R-21, D-22)
  speedPresets: [0.25, 0.5, 1, 2],
  playbackDefaultSpeed: 1,
  shuttleTickMs: 100,           // guess pending E-10
  autoStopDurationSec: 150,     // match length ~2:30 (D-10); blank/0 = manual stop
  eventName: null,              // human event name for take names (M5.5 SET/MENU)
  roundPrefix: 'Qualification', // round/prefix component of take names (D-9)
  matchNumber: 1,               // current match number (auto-increments at runtime; FMS overrides when armed)
  fms: {                        // seam only in v1 (D-11); the key lives in this gitignored file, never logged (R-49)
    enabled: false,
    host: '',
    key: '',
    failover: 'manual',         // revert to manual on connection failure
    postRollSec: 0,
  },
});

export class SettingsStore {
  /** @param {{file: string}} opts absolute path of the settings JSON file */
  constructor({ file }) {
    if (!file) throw new Error('SettingsStore requires { file }');
    this.file = file;
  }

  /**
   * Load settings. Missing file → DEFAULT_SETTINGS (first run; the file is
   * NOT created here). Malformed JSON or wrong shape → throws.
   */
  async load() {
    let text;
    try {
      text = await fs.readFile(this.file, 'utf8');
    } catch (e) {
      if (e.code === 'ENOENT') return structuredClone(DEFAULT_SETTINGS);
      throw e;
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (e) {
      throw new Error(`settings file is not valid JSON (${this.file}): ${e.message}`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`settings file must contain a JSON object (${this.file})`);
    }
    // Shallow-merge over defaults; unknown keys pass through (forward compat),
    // missing keys take the default.
    return { ...structuredClone(DEFAULT_SETTINGS), ...parsed };
  }

  /**
   * Persist settings atomically. The object must be a plain JSON-serializable
   * object; validation of semantics (roster keys, label counts) belongs to
   * callers that mutate it, not to the writer.
   */
  async save(settings) {
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
      throw new Error('save requires a settings object');
    }
    const body = JSON.stringify(settings, null, 2) + '\n';
    const tmp = this.file + '.tmp';
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    await fs.writeFile(tmp, body, 'utf8');
    await fs.rename(tmp, this.file);
  }
}