import { test } from 'node:test';
import assert from 'node:assert/strict';
import { askOf, claudeMessage, codexMessage } from '../lib.mjs';

const questions = [{ header: 'Routing', question: 'Which routing is OK for the spike?', multiSelect: false, options: [{ label: 'Global', description: 'From eu-central-1, synthetic data only.' }, { label: 'US Geo', description: 'Predictable US-only routing.' }] }];

test("Claude's AskUserQuestion: the questions as written ride on its message", () => {
  const m = claudeMessage({ type: 'assistant', timestamp: 't', message: { content: [{ type: 'tool_use', name: 'AskUserQuestion', input: { questions } }] } });
  assert.deepEqual(m.ask.questions[0], { header: 'Routing', question: 'Which routing is OK for the spike?', multi: false, options: [{ label: 'Global', description: 'From eu-central-1, synthetic data only.' }, { label: 'US Geo', description: 'Predictable US-only routing.' }] });
});

test("Codex's request_user_input (arguments as JSON text)", () => {
  const m = codexMessage({ type: 'response_item', timestamp: 't', payload: { type: 'function_call', name: 'request_user_input', arguments: JSON.stringify({ questions: [{ id: 'routing', header: 'Routing', question: 'Which routing?', options: [{ label: 'Global', description: 'cheap' }] }] }) } });
  assert.equal(m.ask.questions[0].question, 'Which routing?');
  assert.equal(m.ask.questions[0].options[0].description, 'cheap');
});

test("OpenCode's question tool, options as text or objects, several at once", () => {
  const a = askOf('question', { questions: [{ question: 'Pick a color', header: 'Color', multiple: true, options: ['Red', { label: 'Blue', description: 'calm' }] }] });
  assert.deepEqual(a.questions[0], { header: 'Color', question: 'Pick a color', multi: true, options: [{ label: 'Red', description: '' }, { label: 'Blue', description: 'calm' }] });
});

test('other tools and empty questions are not questions', () => {
  assert.equal(askOf('Bash', { questions }), null);
  assert.equal(askOf('AskUserQuestion', { questions: [] }), null);
  assert.equal(askOf('AskUserQuestion', {}), null);
  assert.equal(claudeMessage({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: '/x' } }] } }).ask, undefined);
});
