// Notion → Discord for the Drive Minds "Company Tasks" board
// (Online shop system page). Runs on GitHub Actions, no server.
//
// MODE=watch  (every 10 min): posts new tasks and property changes.
//   ✅ Done · 🚧 Started · ↩️ Moved back · 👤 Reassigned · 📅 Due changed · ✏️ Updated
// MODE=digest (every day, 22:00 Seoul): one summary of overdue / due today / due this week / in progress.
//
// Watch mode keeps an encrypted snapshot of the board in the Actions cache. The first
// run (or a run after the cache is lost) only takes the snapshot and posts nothing.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

// ---------- the board ----------
const BOARD = {
  // Inline "Company Tasks" database on https://app.notion.com/p/Online-shop-system-3e0485dc6c838046ba47e7d6875802ce
  databaseId: '3e0485dc6c8380a8a036ffa40a140b73',
  props: { title: 'Name', status: 'Status', person: 'Person', priority: 'Priority', due: 'Due', area: 'Area' },
  status: { todo: 'Not started', doing: 'In progress', done: 'Done' },
  timeZone: 'Asia/Seoul',
};
const P = BOARD.props;
const WATCHED = [P.title, P.status, P.person, P.priority, P.due, P.area];

const COLORS = { done: 0x2ecc71, doing: 0x2e7cd1, todo: 0x9b9a97, assign: 0x9b59b6, due: 0xf39c12, edit: 0x5865f2, high: 0xe74c3c };
const PRIORITY_ICON = { High: '🔴', Medium: '🟡', Low: '⚪' };

// ---------- config ----------
const NOTION_TOKEN = required('NOTION_TOKEN');
const DISCORD_WEBHOOK_URL = required('DISCORD_WEBHOOK_URL');
const DATABASE_ID = parseDatabaseId(process.env.NOTION_DATABASE_ID || BOARD.databaseId);
const MODE = (process.env.MODE || 'watch').trim();
const DISCORD_USERNAME = process.env.DISCORD_USERNAME || 'Company Tasks';
const STATE_FILE = process.env.STATE_FILE || '.state/state.enc';
const LOOKBACK_MS = 10 * 60 * 1000;
// Optional: "Temuulen Ariunbaatar=123456789012345678, Bilguudei Baljinnyam=…" (Notion name = Discord user ID)
const MENTIONS = Object.fromEntries(
  (process.env.DISCORD_MENTIONS || '').split(',').map(s => s.split('=').map(x => x.trim())).filter(([n, id]) => n && /^\d+$/.test(id || ''))
);
const NOTION_VERSION = '2022-06-28';

function required(name) {
  const v = process.env[name]?.trim();
  if (!v) { console.error(`Missing ${name}. Add it under Settings → Secrets and variables → Actions.`); process.exit(1); }
  return v;
}

function parseDatabaseId(input) {
  const last = input.trim().split('?')[0].split('#')[0].replace(/\/+$/, '').split('/').pop();
  const id = last.replace(/-/g, '').slice(-32);
  if (!/^[0-9a-f]{32}$/i.test(id)) { console.error('NOTION_DATABASE_ID does not look like a Notion database ID or URL.'); process.exit(1); }
  return id.toLowerCase();
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------- encrypted state ----------
const KEY = crypto.createHash('sha256').update('notion-discord-state:' + NOTION_TOKEN).digest();

function loadState() {
  if (!fs.existsSync(STATE_FILE)) return null;
  try {
    const buf = fs.readFileSync(STATE_FILE);
    const d = crypto.createDecipheriv('aes-256-gcm', KEY, buf.subarray(0, 12));
    d.setAuthTag(buf.subarray(12, 28));
    return JSON.parse(Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString('utf8'));
  } catch {
    console.warn('Saved state could not be read (token changed?). Starting fresh.');
    return null;
  }
}

function saveState(state) {
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', KEY, iv);
  const data = Buffer.concat([c.update(JSON.stringify(state), 'utf8'), c.final()]);
  fs.writeFileSync(STATE_FILE, Buffer.concat([iv, c.getAuthTag(), data]));
}

// ---------- Notion ----------
async function notion(endpoint, body) {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(`https://api.notion.com/v1/${endpoint}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${NOTION_TOKEN}`, 'Notion-Version': NOTION_VERSION, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (res.ok) return res.json();
    if ((res.status === 429 || res.status >= 500) && attempt < 5) {
      await sleep((Number(res.headers.get('retry-after')) || attempt * 2) * 1000);
      continue;
    }
    if (res.status === 404) throw new Error('Notion returned 404: connect the integration to the "Online shop system" page (••• → Connections).');
    throw new Error(`Notion API ${res.status}: ${await res.text()}`);
  }
}

async function queryAll(filter) {
  const pages = [];
  let cursor;
  do {
    const body = { page_size: 100, sorts: [{ timestamp: 'last_edited_time', direction: 'ascending' }] };
    if (filter) body.filter = filter;
    if (cursor) body.start_cursor = cursor;
    const res = await notion(`databases/${DATABASE_ID}/query`, body);
    pages.push(...res.results.filter(p => p.object === 'page' && !p.archived && !p.in_trash));
    cursor = res.has_more ? res.next_cursor : undefined;
  } while (cursor);
  return pages;
}

const plain = rich => (rich || []).map(t => t.plain_text).join('');

function propToText(p) {
  if (!p) return '';
  switch (p.type) {
    case 'title': return plain(p.title);
    case 'rich_text': return plain(p.rich_text);
    case 'status': return p.status?.name || '';
    case 'select': return p.select?.name || '';
    case 'multi_select': return p.multi_select.map(o => o.name).join(', ');
    case 'people': return p.people.map(u => u.name || 'someone').join(', ');
    case 'date': return p.date ? (p.date.end ? `${p.date.start}/${p.date.end}` : p.date.start) : '';
    case 'number': return p.number == null ? '' : String(p.number);
    case 'checkbox': return p.checkbox ? 'Yes' : 'No';
    default: return '';
  }
}

function task(page) {
  const get = name => propToText(page.properties[name]);
  return {
    id: page.id,
    url: page.url,
    title: get(P.title) || 'Untitled',
    status: get(P.status) || BOARD.status.todo,
    person: get(P.person),
    priority: get(P.priority),
    due: get(P.due),
    area: get(P.area),
    created: page.created_time,
    edited: page.last_edited_time,
  };
}

function snapshot(page) {
  const props = {};
  for (const name of WATCHED) if (page.properties[name]) props[name] = propToText(page.properties[name]);
  return { props };
}

// ---------- dates (Seoul time) ----------
const dayFmt = new Intl.DateTimeFormat('en-CA', { timeZone: BOARD.timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
const todayStr = () => dayFmt.format(new Date());               // "2026-12-02"
const addDays = (ymd, n) => new Date(Date.parse(ymd + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);
const dueDay = due => {                                          // first day of a Due value, in Seoul time
  if (!due) return '';
  const start = due.split('/')[0];
  return start.length === 10 ? start : dayFmt.format(new Date(start));
};

function prettyDate(value) {
  if (!value) return '';
  const fmt = v => {
    if (v.length === 10) {
      return new Date(v + 'T00:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' });
    }
    return new Date(v).toLocaleString('en-US', { timeZone: BOARD.timeZone, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  };
  return value.split('/').map(fmt).join(' → ');
}

function dueLabel(t) {
  if (!t.due) return '';
  const d = dueDay(t.due), today = todayStr();
  let tag = '';
  if (t.status !== BOARD.status.done) {
    if (d < today) tag = ' ⚠️ overdue';
    else if (d === today) tag = ' · today';
    else if (d === addDays(today, 1)) tag = ' · tomorrow';
  }
  return prettyDate(t.due) + tag;
}

// ---------- Discord ----------
const clip = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
const shownValue = (name, v) => (v === '' ? '*(empty)*' : clip(name === P.due ? prettyDate(v) : v, 300));

function contextLine(t) {
  return [
    t.area && `🏷️ ${t.area}`,
    t.priority && `${PRIORITY_ICON[t.priority] || '•'} ${t.priority}`,
    t.person && `👤 ${t.person}`,
    t.due && `📅 ${dueLabel(t)}`,
  ].filter(Boolean).join('  ·  ');
}

function mentionFor(names) {
  return (names || '').split(',').map(n => MENTIONS[n.trim()]).filter(Boolean).map(id => `<@${id}>`);
}

function newTaskMessage(t) {
  return {
    embed: {
      title: clip(`🆕 ${t.title}`, 256),
      url: t.url,
      description: clip(`${contextLine(t) || '*No details yet*'}\n**Status:** ${t.status}`, 4000),
      color: t.priority === 'High' ? COLORS.high : COLORS.todo,
      footer: { text: 'New task' },
      timestamp: t.created,
    },
    mentions: mentionFor(t.person),
  };
}

function changeMessage(t, changes) {
  const changed = Object.fromEntries(changes.map(c => [c.name, c]));
  let icon = '✏️', label = 'Updated', color = COLORS.edit, mentions = [];
  const st = changed[P.status];
  if (st && st.after === BOARD.status.done) { icon = '✅'; label = 'Done'; color = COLORS.done; }
  else if (st && st.after === BOARD.status.doing) { icon = '🚧'; label = 'Started'; color = COLORS.doing; }
  else if (st) { icon = '↩️'; label = `Moved to ${st.after || BOARD.status.todo}`; color = COLORS.todo; }
  else if (changed[P.person]) { icon = '👤'; label = 'Reassigned'; color = COLORS.assign; }
  else if (changed[P.due]) { icon = '📅'; label = 'Due date changed'; color = COLORS.due; }

  // Ping people who were newly assigned.
  if (changed[P.person]) {
    const before = new Set(changed[P.person].before.split(',').map(s => s.trim()));
    mentions = mentionFor(changed[P.person].after.split(',').filter(n => !before.has(n.trim())).join(','));
  }

  const lines = changes.map(c => `**${c.name}:** ${shownValue(c.name, c.before)} → **${shownValue(c.name, c.after)}**`);
  return {
    embed: {
      title: clip(`${icon} ${t.title}`, 256),
      url: t.url,
      description: clip(`${lines.join('\n')}\n\n${contextLine(t)}`.trim(), 4000),
      color,
      footer: { text: label },
      timestamp: t.edited,
    },
    mentions,
  };
}

function diff(before, after) {
  const changes = [];
  for (const name of WATCHED) {
    if (!(name in before) || !(name in after)) continue;
    if (before[name] !== after[name]) changes.push({ name, before: before[name], after: after[name] });
  }
  return changes;
}

const embedSize = e => (e.title || '').length + (e.description || '').length + (e.footer?.text || '').length
  + (e.fields || []).reduce((n, f) => n + f.name.length + f.value.length, 0);

function batches(items) {
  const out = [];
  let cur = [], size = 0;
  for (const item of items) {
    const s = embedSize(item.msg.embed);
    if (cur.length && (cur.length === 10 || size + s > 5800)) { out.push(cur); cur = []; size = 0; }
    cur.push(item); size += s;
  }
  if (cur.length) out.push(cur);
  return out;
}

async function postToDiscord(embeds, mentions = []) {
  const unique = [...new Set(mentions)];
  const payload = {
    username: DISCORD_USERNAME,
    embeds,
    allowed_mentions: { parse: [], users: unique.map(m => m.replace(/\D/g, '')) },
  };
  if (unique.length) payload.content = unique.join(' ');
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(`${DISCORD_WEBHOOK_URL}?wait=true`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
    });
    if (res.ok) return;
    if (res.status === 429 && attempt < 5) {
      const data = await res.json().catch(() => ({}));
      await sleep((data.retry_after ?? attempt) * 1000 + 250);
      continue;
    }
    if (res.status >= 500 && attempt < 3) { await sleep(attempt * 2000); continue; }
    throw new Error(`Discord webhook ${res.status}: ${await res.text()}`);
  }
}

// ---------- watch mode ----------
async function watch() {
  const runStartedAt = new Date().toISOString();
  let state = loadState();

  if (!state || state.databaseId !== DATABASE_ID) {
    const pages = await queryAll();
    state = { databaseId: DATABASE_ID, lastRun: runStartedAt, pages: {} };
    for (const p of pages) state.pages[p.id] = snapshot(p);
    saveState(state);
    console.log(`First run: took a snapshot of ${pages.length} tasks. Nothing posted; changes from now on will be.`);
    return;
  }

  const since = new Date(Date.parse(state.lastRun) - LOOKBACK_MS).toISOString();
  const pages = await queryAll({ timestamp: 'last_edited_time', last_edited_time: { on_or_after: since } });

  const items = [];
  for (const page of pages) {
    const snap = snapshot(page);
    const prev = state.pages[page.id];
    const t = task(page);
    if (!prev) {
      const isNew = Date.parse(page.created_time) >= Date.parse(since);
      items.push({ id: page.id, snap, msg: isNew ? newTaskMessage(t) : null });
    } else {
      const changes = diff(prev.props, snap.props);
      if (!changes.length) continue;
      // A brand-new card often gets renamed right after creation: don't report "Untitled → X".
      const onlyRename = changes.length === 1 && changes[0].name === P.title && changes[0].before === '';
      items.push({ id: page.id, snap, msg: onlyRename ? null : changeMessage(t, changes) });
    }
  }

  for (const it of items.filter(i => !i.msg)) state.pages[it.id] = it.snap;
  const toPost = items.filter(i => i.msg);

  try {
    for (const batch of batches(toPost)) {
      await postToDiscord(batch.map(i => i.msg.embed), batch.flatMap(i => i.msg.mentions));
      for (const it of batch) state.pages[it.id] = it.snap;
    }
    state.lastRun = runStartedAt;
  } finally {
    saveState(state);
  }
  console.log(`Checked ${pages.length} recently edited tasks, posted ${toPost.length} update(s).`);
}

// ---------- digest mode ----------
async function digest() {
  const open = (await queryAll({ property: P.status, status: { does_not_equal: BOARD.status.done } })).map(task);
  const today = todayStr(), weekEnd = addDays(today, 7);
  const prioRank = t => ({ High: 0, Medium: 1, Low: 2 }[t.priority] ?? 3);
  const byDue = (a, b) => (dueDay(a.due) || '9999').localeCompare(dueDay(b.due) || '9999') || prioRank(a) - prioRank(b);

  const overdue = open.filter(t => t.due && dueDay(t.due) < today).sort(byDue);
  const dueToday = open.filter(t => t.due && dueDay(t.due) === today).sort(byDue);
  const thisWeek = open.filter(t => t.due && dueDay(t.due) > today && dueDay(t.due) <= weekEnd).sort(byDue);
  const doing = open.filter(t => t.status === BOARD.status.doing && !(t.due && dueDay(t.due) <= weekEnd)).sort(byDue);
  const noDue = open.filter(t => !t.due);
  const unassigned = open.filter(t => !t.person);

  if (!open.length) { console.log('No open tasks; digest skipped.'); return; }

  const line = t => {
    const bits = [t.person && `👤 ${t.person}`, t.priority && `${PRIORITY_ICON[t.priority] || ''} ${t.priority}`, t.due && prettyDate(t.due)].filter(Boolean);
    return `• [${clip(t.title, 80)}](${t.url})${bits.length ? ' — ' + bits.join(' · ') : ''}`;
  };
  const field = (name, list) => {
    if (!list.length) return null;
    let value = '';
    for (const [i, t] of list.entries()) {
      const next = value + line(t) + '\n';
      if (next.length > 980) { value += `…and ${list.length - i} more`; break; }
      value = next;
    }
    return { name: `${name} (${list.length})`, value: value.trim() };
  };

  const fields = [
    field('⚠️ Overdue', overdue),
    field('📅 Due today', dueToday),
    field('🗓️ Next 7 days', thisWeek),
    field('🚧 In progress', doing),
  ].filter(Boolean);

  const notes = [];
  if (noDue.length) notes.push(`📭 ${noDue.length} open task${noDue.length > 1 ? 's have' : ' has'} no due date`);
  if (unassigned.length) notes.push(`🙋 ${unassigned.length} unassigned`);

  const embed = {
    title: `📋 Company Tasks — ${prettyDate(today)}`,
    url: 'https://app.notion.com/p/Online-shop-system-3e0485dc6c838046ba47e7d6875802ce',
    description: `**${open.length}** open task${open.length > 1 ? 's' : ''}${notes.length ? '\n' + notes.join('  ·  ') : ''}`,
    color: overdue.length ? COLORS.high : COLORS.doing,
    fields,
    footer: { text: 'Daily digest' },
  };
  const mentions = [...overdue, ...dueToday].flatMap(t => mentionFor(t.person));
  await postToDiscord([embed], mentions);
  console.log(`Digest posted: ${open.length} open, ${overdue.length} overdue, ${dueToday.length} due today.`);
}

(MODE === 'digest' ? digest() : watch()).catch(err => {
  console.error(err.message || err);
  process.exit(1);
});
