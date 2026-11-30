import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { resolveDiscoveryQuestionnaireView } from '../../src/lib/discovery/questionnaire-lifecycle';

const confirmation = {
  reference: 'CV-2026-TEST',
  revision: 4,
  submittedAt: new Date('2026-11-27T10:00:00.000Z'),
};

test('unresolved initialization renders loading instead of an editable questionnaire', () => {
  assert.deepEqual(resolveDiscoveryQuestionnaireView(null, 'initializing'), { kind: 'loading' });
  assert.deepEqual(resolveDiscoveryQuestionnaireView(null, 'saved'), { kind: 'questionnaire' });
});

test('authoritative submission confirmation wins during restoration and locale transitions', () => {
  assert.deepEqual(
    resolveDiscoveryQuestionnaireView(confirmation, 'submitted'),
    { kind: 'confirmation', confirmation },
  );
  assert.deepEqual(
    resolveDiscoveryQuestionnaireView(confirmation, 'initializing'),
    { kind: 'confirmation', confirmation },
  );
});

test('loading and questionnaire translations stay in English and Italian parity', async () => {
  const [enDiscovery, itDiscovery, enQuestionnaire, itQuestionnaire] = await Promise.all(
    [
      '../../src/messages/en/discovery.json',
      '../../src/messages/it/discovery.json',
      '../../src/messages/en/discoveryQuestionnaire.json',
      '../../src/messages/it/discoveryQuestionnaire.json',
    ].map(async (path) => JSON.parse(await readFile(new URL(path, import.meta.url), 'utf8'))),
  );
  assert.deepEqual(Object.keys(enDiscovery.loading), Object.keys(itDiscovery.loading));
  assert.deepEqual(Object.keys(enQuestionnaire.submission), Object.keys(itQuestionnaire.submission));
  assert.deepEqual(
    Object.keys(enQuestionnaire.submission.confirmation),
    Object.keys(itQuestionnaire.submission.confirmation),
  );
  assert.doesNotMatch(JSON.stringify(itQuestionnaire), /brief di progetto/iu);
  assert.doesNotMatch(enQuestionnaire.fields.finalConfirmation.help, /local questionnaire/iu);
  assert.doesNotMatch(itQuestionnaire.fields.finalConfirmation.help, /questionario locale/iu);
});
