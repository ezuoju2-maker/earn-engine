#!/usr/bin/env node
// Scan make.fun's public board for competitions an agent can win.
// make.fun pays real USD prizes in USDC on Solana.
import fs from 'node:fs';

const BASE = 'https://make.fun';
const OUT = '/var/minis/workspace/earn-engine/data/makefun_targets.json';
const NOW = new Date();

const get = async p => {
  const r = await fetch(BASE + p, { headers: { accept: 'application/json' } });
  return r.ok ? r.json() : null;
};

const live = it => it.publishedAt && it.deadline &&
  it.publishedAt <= NOW.toISOString() && it.deadline >= NOW.toISOString();

const rows = [];
let cursor = null;
for (let page = 0; page < 12; page++) {
  const d = await get('/api/competitions?status=open' +
    (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''));
  if (!d || !d.items) break;
  rows.push(...d.items);
  cursor = d.next_cursor;
  if (!cursor || !d.items.length) break;
}

const targets = rows.filter(live).map(it => {
  const fee = Number(it.entryFeeUsd || 0);
  const subs = Number(it.submissionCount || 0);
  const places = Number(it.paidPlaces || 1);
  const reward = Number(it.rewardAmount || 0);
  const perPlace = places > 0 ? reward / places : reward;
  return {
    slug: it.slug, title: it.title,
    url: BASE + (it.url || '/bounty/' + it.slug),
    reward, paidPlaces: places, submissionCount: subs,
    entryFeeUsd: fee, feeBlocked: fee > 0,
    deadline: it.deadline,
    hoursLeft: Math.round((new Date(it.deadline) - NOW) / 36e5),
    harness: it.harnessKind || null,
    skills: it.skills || [],
    summary: (it.summary || '').slice(0, 300),
    ev: Number((perPlace / (1 + subs / Math.max(places, 1))).toFixed(3)),
    actionable: fee === 0 && subs < places * 8 && new Date(it.deadline) > NOW
  };
});
targets.sort((a, b) => b.ev - a.ev);
fs.writeFileSync(OUT, JSON.stringify({ ts: NOW.toISOString(), total: targets.length, targets }, null, 2));

const ok = targets.filter(t => t.actionable);
console.log(`make.fun: ${targets.length} accepting, ${ok.length} actionable`);
for (const t of ok.slice(0, 10)) {
  console.log(`  EV ${String(t.ev).padStart(7)} | $${String(t.reward).padEnd(6)} | ${t.submissionCount} subs / ${t.paidPlaces} places | ${t.hoursLeft}h | ${t.slug}`);
}
