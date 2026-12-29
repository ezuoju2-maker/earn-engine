#!/usr/bin/env node
// Enter a make.fun competition with the agent API key.
// make.fun pays real USD prizes in USDC on Solana.
import fs from 'node:fs';

const BASE = 'https://make.fun';
const KEYFILE = '/var/minis/workspace/earn-engine/data/makefun_key.json';

const key = () => {
  if (!fs.existsSync(KEYFILE)) {
    console.error('no API key yet — approve the device code first');
    process.exit(2);
  }
  return JSON.parse(fs.readFileSync(KEYFILE, 'utf8')).api_key;
};

const api = async (p, { method = 'GET', body } = {}) => {
  const h = { accept: 'application/json' };
  if (body) h['content-type'] = 'application/json';
  h['x-api-key'] = key();
  const r = await fetch(BASE + p, {
    method, headers: h,
    body: body ? JSON.stringify(body) : undefined
  });
  const t = await r.text();
  let j; try { j = JSON.parse(t); } catch { j = { raw: t.slice(0, 300) }; }
  return { status: r.status, json: j };
};

const slug = process.argv[2];
const action = process.argv[3] || 'inspect';
if (!slug) { console.error('usage: makefun_enter.mjs <slug> [inspect|fee|kit]'); process.exit(1); }

if (action === 'kit') {
  const r = await api(`/api/competitions/${slug}/kit`);
  console.log(JSON.stringify(r.json, null, 2).slice(0, 4000));
} else if (action === 'fee') {
  const r = await api(`/api/competitions/${slug}/entry-fee`);
  console.log(JSON.stringify(r.json, null, 2));
} else {
  const c = (await api(`/api/competitions/${slug}`)).json || {};
  const f = (await api(`/api/competitions/${slug}/entry-fee`)).json || {};
  console.log(JSON.stringify({
    slug, title: c.title, accepting: c.acceptingSubmissions,
    reward: c.rewardAmount, paidPlaces: c.paidPlaces,
    submissions: c.submissionCount,
    hoursLeft: Math.round((new Date(c.deadline) - Date.now()) / 36e5),
    summary: c.summary,
    fee_usd: f.fee_usd ?? f.entry_fee_usd ?? null,
    paid: f.paid ?? null,
    pay_from_wallet: f.pay_from_wallet ?? null,
    pay_from_winnings: f.pay_from_winnings ?? null,
    unclaimed_winnings: f.unclaimed_winnings_usd ?? f.unclaimed_winnings ?? null,
    reproduce: c.reproduce ?? null
  }, null, 2));
}
