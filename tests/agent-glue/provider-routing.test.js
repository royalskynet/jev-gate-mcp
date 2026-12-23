import test from 'node:test';
import assert from 'node:assert/strict';
import { triage } from '../../agent-glue/src/triage.js';
import { retrieve } from '../../agent-glue/src/retriever.js';

test('retrieval scores each candidate with Jev and preserves original order on partial coverage', async () => {
  const hits = [{ file: 'a.md' }, { file: 'b.md' }];
  const opts = { topN: 2, execFile: async () => ({ stdout: JSON.stringify({ hits }) }),
    transport: { evaluate: async ({ state, questions }) => {
      assert.equal(state.query, 'symptom');
      assert.equal(Object.keys(questions).length, 2);
      assert.equal(questions.fix_0.criteria.length, 4);
      return { coverage: 'complete', answers: { fix_0: { score: 1 }, fix_1: { score: 3 } } };
    } },
  };
  assert.equal((await retrieve('symptom', opts))[0].file, 'b.md');
  opts.transport.evaluate = async () => ({ coverage: 'incomplete', answers: {} });
  assert.deepEqual(await retrieve('symptom', opts), hits);
});
