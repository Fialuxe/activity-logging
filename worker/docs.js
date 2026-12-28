// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Puts one day of the owner's diary into a Google Doc that
 * somebody else reads and comments on, newest day first:
 *
 *   (anything)            never touched
 *   20261228              HEADING_3
 *   0700 起床              the day, one paragraph per line
 *   【思ったこと・感じたこと】  HEADING_4, then a list
 *   【質問など】             HEADING_4, then paragraphs
 *   20261227 …
 *
 * Only paragraphs this app wrote are changed or removed, and only while
 * they still read as it left them: what people edited in the document
 * stays theirs. Pure functions; the caller sends the requests.
 */

const DAY_RE = /^\s*(20\d{6})(?!\d)/;
const PARTS = [
  {name: 'day', title: null},
  {name: 'feel', title: '【思ったこと・感じたこと】', match: /^【思ったこと/},
  {name: 'ask', title: '【質問など】', match: /^【質問/},
];
/** A line break inside one paragraph. */
const SOFT_BREAK = '\u000b';

/**
 * @param {!Object} doc A documents.get response with tab contents.
 * @return {{tabId: ?string, paragraphs: !Array<!Object>,
 *     days: !Array<{date: string, from: number, to: number}>}} The tab
 *     that holds the diary; from/to index into paragraphs.
 */
export function readDiary(doc) {
  const flat = (tabs) => (tabs || []).flatMap(
      (t) => [t, ...flat(t.childTabs)]);
  let best = null;
  for (const tab of flat(doc.tabs)) {
    const paragraphs = (tab.documentTab?.body?.content || []).map((e) => ({
      start: e.startIndex ?? 0,
      end: e.endIndex,
      style: e.paragraph?.paragraphStyle?.namedStyleType ?? null,
      bullet: Boolean(e.paragraph?.bullet),
      // Anything but text (an image, a chip) makes a paragraph not ours.
      text: (e.paragraph?.elements || []).map(
          (x) => x.textRun ? x.textRun.content : '\ufffc')
          .join('').replace(/\n$/, ''),
    }));
    const days = [];
    paragraphs.forEach((p, i) => {
      const date = p.style?.startsWith('HEADING') &&
          DAY_RE.exec(p.text)?.[1];
      if (!date) return;
      if (days.length) days.at(-1).to = i;
      days.push({date, from: i, to: paragraphs.length});
    });
    if (!best || days.length > best.days.length) {
      best = {tabId: tab.tabProperties?.tabId ?? null, paragraphs, days};
    }
  }
  return best;
}

/**
 * Plans the document edits that bring one day up to date.
 * @param {!Object} diary From readDiary.
 * @param {string} date "YYYYMMDD".
 * @param {!Array<{key: string, part: string, text: string}>} lines The
 *     day as it should read, in order. part: 'day', 'feel' or 'ask'.
 * @param {!Object<string, string>} before What this app wrote last time,
 *     key to text.
 * @return {{requests: !Array<!Object>, written: !Object<string, string>,
 *     kept: !Array<string>}} written: pass it as `before` next time;
 *     kept: keys left alone because the document was edited there.
 */
export function planDay(diary, date, lines, before = {}) {
  const wanted = lines.map((l) => ({
    ...l, text: l.text.trim().replace(/\s*\n\s*/g, SOFT_BREAK),
  })).filter((l) => l.text);
  const found = diary.days.find((d) => d.date === date);
  const written = {};
  const kept = [];
  if (!found) {
    // Above the first older day; days need not be in perfect order.
    const next = diary.days.find((d) => d.date < date);
    if (!next) throw new Error('no older day to put this one above');
    const at = diary.paragraphs[next.from].start;
    const block = [{text: date, style: 'HEADING_3'}];
    for (const part of PARTS) {
      if (part.title) block.push({text: part.title, style: 'HEADING_4'});
      for (const l of wanted.filter((x) => x.part === part.name)) {
        block.push({text: l.text, bullet: part.name === 'feel'});
        written[l.key] = l.text;
      }
    }
    return {requests: insertion(diary.tabId, at, block), written, kept};
  }

  const own = diary.paragraphs.slice(found.from, found.to);
  // Which part each paragraph is in, and each part's last filled line.
  const last = {day: 0};
  let part = 'day';
  own.forEach((p, i) => {
    const heading = i > 0 && PARTS.find((x) => x.match?.test(p.text));
    if (heading) part = heading.name;
    p.part = part;
    if (heading || p.text.trim()) last[part] = i;
  });
  const used = new Set([0]);
  const claim = (text, partName) => {
    const i = own.findIndex((p, n) => !used.has(n) && p.text === text &&
        (!partName || p.part === partName) && !PARTS.some(
            (x) => x.match?.test(p.text)));
    if (i >= 0) used.add(i);
    return i;
  };
  const edits = []; // {at, order, requests}
  const keys = new Set(wanted.map((l) => l.key));
  const lowest = {};
  const remove = (i) => {
    // The document's very last line break cannot be deleted.
    if (found.from + i === diary.paragraphs.length - 1) return;
    edits.push({at: own[i].start, requests: [{deleteContentRange: {range:
      span(diary.tabId, own[i].start, own[i].end)}}]});
  };
  const place = new Map(); // key -> paragraph index, for what is there.
  for (const l of wanted) {
    const old = before[l.key];
    let i = old === undefined ? -1 : claim(old, l.part);
    if (i >= 0 && i < (lowest[l.part] ?? 0)) {
      // It moved up past another line, e.g. its time was corrected.
      remove(i);
      continue;
    }
    if (i >= 0) {
      if (old !== l.text) {
        edits.push({at: own[i].start,
          requests: rewording(diary.tabId, own[i].start, old, l.text)});
      }
    } else {
      i = claim(l.text, l.part);
      if (i < 0 && old !== undefined) {
        kept.push(l.key);
        written[l.key] = old;
        continue;
      }
    }
    if (i >= 0) {
      place.set(l.key, i);
      lowest[l.part] = Math.max(lowest[l.part] ?? 0, i);
      written[l.key] = l.text;
    }
  }
  for (const [key, text] of Object.entries(before)) {
    if (keys.has(key)) continue;
    const i = claim(text);
    if (i >= 0) remove(i);
  }
  // New lines go below the line they follow in the app.
  const fresh = new Map(); // paragraph index -> lines
  const missing = PARTS.filter((p) => last[p.name] === undefined &&
      wanted.some((l) => l.part === p.name));
  for (const {name} of PARTS.filter((p) => !missing.includes(p))) {
    const mine = wanted.filter((l) => l.part === name);
    const heading = own.findIndex((p, i) => name === 'day' ? i === 0 :
      i > 0 && PARTS.find((x) => x.name === name).match.test(p.text));
    let after = null;
    for (const l of mine) {
      if (place.has(l.key)) {
        after = place.get(l.key);
      } else if (!kept.includes(l.key)) {
        const spot = after ?? timeSpot(own, name, l, heading) ??
            (mine.some((x) => place.has(x.key)) ? heading : last[name]);
        if (!fresh.has(spot)) fresh.set(spot, []);
        fresh.get(spot).push({text: l.text, bullet: name === 'feel'});
        written[l.key] = l.text;
      }
    }
  }
  for (const {name, title} of missing) {
    const spot = own.length - 1;
    if (!fresh.has(spot)) fresh.set(spot, []);
    fresh.get(spot).push({text: title, style: 'HEADING_4'});
    for (const l of wanted.filter((x) => x.part === name)) {
      fresh.get(spot).push({text: l.text, bullet: name === 'feel'});
      written[l.key] = l.text;
    }
  }
  for (const [i, block] of fresh) {
    const atEnd = found.from + i === diary.paragraphs.length - 1;
    edits.push({at: atEnd ? own[i].end - 1 : own[i].end,
      requests: insertion(diary.tabId, own[i].end, block, atEnd)});
  }
  // From the bottom up, so that no edit moves another's position. Where
  // a line starts, its own edits (listed first) precede an insertion.
  edits.sort((a, b) => b.at - a.at);
  return {requests: edits.flatMap((e) => e.requests), written, kept};
}

/** For a day already begun by hand: below the last line with an earlier
 * time, so that times stay in order. */
function timeSpot(own, name, line, heading) {
  if (name !== 'day') return null;
  const time = /^\d{4}(?!\d)/.exec(line.text)?.[0];
  if (!time) return null;
  let spot = heading;
  own.forEach((p, i) => {
    const t = p.part === 'day' && i > 0 && /^\d{4}(?!\d)/.exec(p.text)?.[0];
    if (t && t <= time) spot = i;
  });
  return spot;
}

function span(tabId, startIndex, endIndex) {
  return {startIndex, endIndex, ...(tabId ? {tabId} : {})};
}

/** Changes only the characters that differ, so that comments hanging on
 * the rest of the line stay. */
function rewording(tabId, start, old, text) {
  let head = 0;
  while (head < old.length && head < text.length &&
      old[head] === text[head]) head++;
  let tail = 0;
  while (tail < old.length - head && tail < text.length - head &&
      old.at(-1 - tail) === text.at(-1 - tail)) tail++;
  // Not through the middle of a surrogate pair.
  const low = (s, i) => /[\udc00-\udfff]/.test(s[i] ?? '');
  if (low(old, head) || low(text, head)) head--;
  if (tail > 0 && (low(old, old.length - tail) ||
      low(text, text.length - tail))) tail--;
  const from = start + head;
  const added = text.slice(head, text.length - tail);
  const gone = old.length - tail - head;
  return [
    ...(added ? [{insertText: {text: added,
      location: {index: from, ...(tabId ? {tabId} : {})}}}] : []),
    ...(gone > 0 ? [{deleteContentRange: {range: span(tabId,
        from + added.length, from + added.length + gone)}}] : []),
  ];
}

/** Whole paragraphs, free of the style of what they are put next to. */
function insertion(tabId, at, block, atEnd = false) {
  const text = block.map((b) => b.text).join('\n');
  // The end of a document has no paragraph to go in front of.
  const index = atEnd ? at - 1 : at;
  let start = at;
  const requests = [{insertText: {text: atEnd ? '\n' + text : text + '\n',
    location: {index, ...(tabId ? {tabId} : {})}}}];
  const all = span(tabId, start, start + text.length + 1);
  requests.push(
      {deleteParagraphBullets: {range: all}},
      {updateParagraphStyle: {range: all, fields: '*',
        paragraphStyle: {namedStyleType: 'NORMAL_TEXT'}}},
      {updateTextStyle: {range: span(tabId, start, start + text.length),
        fields: '*', textStyle: {}}});
  const ranges = [];
  for (const b of block) {
    const end = start + b.text.length + 1;
    if (b.style) {
      requests.push({updateParagraphStyle: {range: span(tabId, start, end),
        fields: 'namedStyleType', paragraphStyle: {namedStyleType: b.style}}});
    }
    if (b.bullet) {
      if (ranges.at(-1)?.endIndex === start) ranges.at(-1).endIndex = end;
      else ranges.push(span(tabId, start, end));
    }
    start = end;
  }
  requests.push(...ranges.map((range) => ({createParagraphBullets:
    {range, bulletPreset: 'BULLET_DISC_CIRCLE_SQUARE'}})));
  return requests;
}
