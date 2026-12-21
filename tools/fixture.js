// fixture — dump/load bundles of field state for reproduction (task-19):
// the event log plus a settings subset plus optional fake-fleet faults, so
// field states (degraded takes, frozen TC, orphan tags) reproduce in tests
// and simulate instead of being re-created on the bench. A dump is a
// reproduction snapshot, not a backup: the event store stays the source of
// truth. Writes are atomic (tmp + rename); reads validate loudly — a fixture
// that silently misloads reproduces the wrong state, which is worse than none.
import { promises as fs } from 'node:fs';

const KIND = 'hyperdeck-fixture';
const VERSION = 1;

/** R-49: a fixture never carries a real key. */
function maskKey(settings) {
  const out = structuredClone(settings ?? {});
  if (out.fms && typeof out.fms.key === 'string' && out.fms.key !== '') out.fms.key = '••••••••';
  return out;
}

/**
 * Dump a reproduction bundle: every event of the scope, the settings subset
 * (masked), and optional fake-fleet faults.
 * @param {{eventStore: import('../src/daemon/event-store.js').EventStore, eventId: string,
 *          settings?: object|null, faults?: object|null, file: string}} opts
 * @returns {Promise<{eventId: string, records: number, file: string}>}
 */
export async function dumpFixture({ eventStore, eventId, settings = null, faults = null, file }) {
  if (!eventStore) throw new Error('dumpFixture requires an eventStore');
  if (typeof eventId !== 'string' || !eventId) throw new Error('dumpFixture requires an eventId');
  if (!file) throw new Error('dumpFixture requires a file');
  const events = await eventStore.readAll(eventId);
  const body = { kind: KIND, version: VERSION, eventId, settings: maskKey(settings), faults, events };
  const tmp = `${file}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(body, null, 2) + '\n', 'utf8');
  await fs.rename(tmp, file);
  return { eventId, records: events.length, file };
}

/**
 * Read and validate a fixture bundle; malformed or wrong-kind input throws.
 * @param {string} file
 */
export async function readFixture(file) {
  const body = JSON.parse(await fs.readFile(file, 'utf8'));
  if (!body || body.kind !== KIND) throw new Error(`fixture is not a ${KIND} bundle (${file})`);
  if (body.version !== VERSION) throw new Error(`unsupported fixture version ${body.version} (expected ${VERSION}, ${file})`);
  if (typeof body.eventId !== 'string' || !body.eventId) throw new Error(`fixture missing eventId (${file})`);
  if (!Array.isArray(body.events)) throw new Error(`fixture missing events array (${file})`);
  for (const e of body.events) {
    if (!e || typeof e.type !== 'string' || !e.payload || typeof e.payload !== 'object') {
      throw new Error(`fixture event missing type/payload (${file})`);
    }
  }
  if (body.settings !== null && (typeof body.settings !== 'object' || Array.isArray(body.settings))) {
    throw new Error(`fixture settings must be an object or null (${file})`);
  }
  return body;
}