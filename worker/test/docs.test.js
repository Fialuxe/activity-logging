// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Tests for docs.js against a small stand-in for a Google
 * Doc that applies the same requests the way the Docs API does.
 */

import assert from 'node:assert/strict';
import {test} from 'node:test';

import {planDay, readDiary} from '../docs.js';

/** A document as text plus one style per paragraph. */
class Doc {
  constructor(lines) {
    this.lines = lines.map(([text, style = 'NORMAL_TEXT', bullet = false]) =>
      ({text, style, bullet}));
  }
  json() {
    let at = 1;
    const content = [{endIndex: 1, sectionBreak: {}}];
    for (const {text, style, bullet} of this.lines) {
      const end = at + text.length + 1;
      content.push({startIndex: at, endIndex: end, paragraph: {
        paragraphStyle: {namedStyleType: style}, ...(bullet ? {bullet: {}} : {}),
        elements: [{textRun: {content: text + '\n'}}]}});
      at = end;
    }
    return {tabs: [{tabProperties: {tabId: 't.0'},
      documentTab: {body: {content}}}]};
  }
  /** [line, column] of a document index. */
  spot(index) {
    let at = 1;
    for (let i = 0; i < this.lines.length; i++) {
      const length = this.lines[i].text.length + 1;
      if (index < at + length) return [i, index - at];
      at += length;
    }
    throw new Error('index past the end: ' + index);
  }
  apply(requests) {
    for (const [[kind, r]] of requests.map(Object.entries)) {
      const tab = r.location?.tabId ?? r.range?.tabId;
      assert.equal(tab, 't.0');
      if (kind === 'insertText') {
        const [i, c] = this.spot(r.location.index);
        const line = this.lines[i];
        const parts = (line.text.slice(0, c) + r.text + line.text.slice(c))
            .split('\n');
        this.lines.splice(i, 1, ...parts.map((text) => ({...line, text})));
        continue;
      }
      const {startIndex, endIndex} = r.range;
      assert.ok(endIndex > startIndex);
      const [i, c] = this.spot(startIndex);
      const [j, d] = this.spot(endIndex - 1);
      if (kind === 'deleteContentRange') {
        const last = this.lines[j];
        if (d === last.text.length) { // The line break goes as well.
          assert.ok(j + 1 < this.lines.length, 'deletes the last break');
          const next = this.lines[j + 1];
          this.lines.splice(i, j - i + 2, {
            ...(c === 0 ? next : this.lines[i]),
            text: this.lines[i].text.slice(0, c) + next.text});
        } else {
          this.lines.splice(i, j - i + 1, {...this.lines[i],
            text: this.lines[i].text.slice(0, c) + last.text.slice(d + 1)});
        }
      } else {
        for (const line of this.lines.slice(i, j + 1)) {
          if (kind === 'updateParagraphStyle') {
            line.style = r.paragraphStyle.namedStyleType;
          }
          if (kind === 'createParagraphBullets') line.bullet = true;
          if (kind === 'deleteParagraphBullets') line.bullet = false;
        }
      }
    }
  }
  show() {
    return this.lines.map(({text, style, bullet}) =>
      ({HEADING_3: '### ', HEADING_4: '#### '}[style] ?? '') +
      (bullet ? '・' : '') + text.replaceAll('\u000b', '/'));
  }
}

const FEEL = '【思ったこと・感じたこと】';
const ASK = '【質問など】';
const start = () => new Doc([
  ['決まりごと'], ['20261200より前は別の紙'], [''],
  ['20261217', 'HEADING_3'], ['0700 起床'], [FEEL, 'HEADING_4'],
  ['静かだった', 'NORMAL_TEXT', true], [ASK, 'HEADING_4'], [''],
  ['20261215', 'HEADING_3'], ['0800 起床'],
]);
const line = (key, text, part = 'day') => ({key, text, part});

function publish(doc, date, lines, before) {
  const plan = planDay(readDiary(doc.json()), date, lines, before);
  doc.apply(plan.requests);
  return plan;
}

const day = [
  line('w', '0700 起床'), line('b', '0900 読書会\n二章まで'),
  line('f', '早起きは効く', 'feel'), line('g', '眠い', 'feel'),
  line('q', '次は何章？', 'ask'),
];
const shown = ['### 20261218', '0700 起床', '0900 読書会/二章まで',
  '#### ' + FEEL, '・早起きは効く', '・眠い', '#### ' + ASK, '次は何章？'];

test('a new day goes above the newest one, in its styles', () => {
  const doc = start();
  const before = doc.show();
  const {written} = publish(doc, '20261218', day);
  assert.deepEqual(doc.show(),
      [...before.slice(0, 3), ...shown, ...before.slice(3)]);
  assert.deepEqual(planDay(readDiary(doc.json()), '20261218', day, written),
      {requests: [], written, kept: []});
  // The answer to the first send was lost: nothing is written twice.
  assert.deepEqual(planDay(readDiary(doc.json()), '20261218', day).requests, []);
});

test('a day between two others finds its place', () => {
  const doc = start();
  publish(doc, '20261216', [line('w', '0730 起床')]);
  assert.deepEqual(doc.show().slice(7), ['#### ' + ASK, '', '### 20261216',
    '0730 起床', '#### ' + FEEL, '#### ' + ASK, '### 20261215', '0800 起床']);
});

test('changes touch only what changed, never what people edited', () => {
  const doc = start();
  const {written} = publish(doc, '20261218', day);
  const at = (text) => doc.lines.find((l) => l.text.startsWith(text));
  at('0700').text = '0700 起床（目覚ましなし）'; // Edited in the document.
  doc.lines.splice(doc.lines.indexOf(at('早起き')) + 1, 0,
      {text: 'なぜ効くと思う？', style: 'NORMAL_TEXT', bullet: false});
  const plan = publish(doc, '20261218', [
    line('w', '0710 起床'), line('n', '0830 散歩'),
    line('b', '0900 読書会\n三章まで'),
    line('f', '早起きは効く', 'feel'), line('h', '次は昼に', 'feel'),
    line('q', '次は何章？', 'ask'),
  ], written);
  assert.deepEqual(plan.kept, ['w']);
  assert.equal(plan.written.w, '0700 起床');
  assert.deepEqual(doc.show().slice(3, 13), ['### 20261218',
    '0700 起床（目覚ましなし）', '0830 散歩', '0900 読書会/三章まで',
    '#### ' + FEEL, '・早起きは効く', '・次は昼に', 'なぜ効くと思う？',
    '#### ' + ASK, '次は何章？']);
  // One character out of a line is one character of edits.
  const small = planDay(readDiary(doc.json()), '20261218',
      [line('q', '次は四章？', 'ask')], {q: '次は何章？'}).requests;
  assert.deepEqual(small.map((r) => r.insertText?.text ??
      r.deleteContentRange.range.endIndex -
      r.deleteContentRange.range.startIndex), ['四', 1]);
});

test('a day begun by hand is added to, in order of time', () => {
  const doc = start();
  publish(doc, '20261215', [line('a', '0730 散歩'), line('b', '0900 読書会'),
    line('w', '0800 起床'), line('f', '良い日', 'feel')]);
  assert.deepEqual(doc.show().slice(9), ['### 20261215', '0730 散歩',
    '0800 起床', '0900 読書会', '#### ' + FEEL, '・良い日']);
});

test('any change of the app ends in what the app shows; the rest of the ' +
    'document stays', () => {
  let seed = 7;
  const random = (n) => (seed = (seed * 48271) % 2147483647) % n;
  const words = ['起床', '𠮟られた', '読書会', '図鑑🐢', '図鑑🐇', '大掃除'];
  for (let round = 0; round < 300; round++) {
    const doc = start();
    const [head, tail] = [doc.show().slice(0, 3), doc.show().slice(3)];
    let written = {};
    for (let step = 0; step < 4; step++) {
      const lines = [];
      for (let k = 0; k < 6; k++) {
        if (random(3) === 0) continue;
        lines.push(line('k' + k, `${words[random(6)]}${k}${random(2)}`,
            ['day', 'day', 'day', 'feel', 'feel', 'ask'][k]));
      }
      if (random(2)) lines.sort((a, b) => a.part === b.part ?
        a.text.localeCompare(b.text) : 0);
      written = publish(doc, '20261218', lines, written).written;
      const of = (p, mark = '') => lines.filter((l) => l.part === p)
          .map((l) => mark + l.text);
      assert.deepEqual(doc.show(), [...head, '### 20261218', ...of('day'),
        '#### ' + FEEL, ...of('feel', '・'), '#### ' + ASK, ...of('ask'),
        ...tail]);
    }
  }
});
