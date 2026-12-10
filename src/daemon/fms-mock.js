// fms-mock — the rehearsal mock (D-11 / R-50): an in-process FMS that
// drives a FmsAdapter exactly like the privately-held FMS would, with a
// notification log so a rehearsal (or a bench run) can audit what was
// sent. Duplicate / out-of-sequence injection is just repeated calls —
// the ADAPTER owns idempotency (D-11), the mock never pre-filters.
import { EventEmitter } from 'node:events';

export class FmsMock extends EventEmitter {
  /** @param {import('./fms-adapter.js').FmsAdapter} adapter */
  constructor(adapter) {
    super();
    if (!adapter) throw new Error('FmsMock requires an adapter');
    this.adapter = adapter;
    this.log = []; // every notification sent: {type, matchId, round?, at}
  }

  async matchStart(matchId, round = null) {
    this.log.push({ type: 'match-start', matchId, round, at: new Date().toISOString() });
    const result = await this.adapter.onMatchStart({ matchId, round });
    this.emit('result', { type: 'match-start', matchId, result });
    return result;
  }

  async matchStop(matchId) {
    this.log.push({ type: 'match-stop', matchId, at: new Date().toISOString() });
    const result = await this.adapter.onMatchStop({ matchId });
    this.emit('result', { type: 'match-stop', matchId, result });
    return result;
  }
}