#!/usr/bin/env node
// Pull bounty targets from the edge worker, snapshot them, and keep a tracking
// issue up to date. Designed to run unattended from GitHub Actions.
import fs from 'node:fs';
import path from 'node:path';

const WORKER = process.env.SCOUT_URL || 'https://minis-devshop.ezuoju6.workers.dev';
const REPO = process.env.GITHUB_REPOSITORY || 'ezuoju2-maker/earn-engine';
const TOKEN = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '';
const THRESHOLD = Number(process.env.EV_THRESHOLD || 80);
const STATE = path.join(process.cwd(), 'data', 'targets', 'seen.json');

async function api(p, method = 'GET', body) {
  const r = await fetch(`https://api.github.com${p}`, {
    method,
    headers: {
      authorization: `Bearer ${TOKEN}`,
      accept: 'application/vnd.github+json',
      'content-type': 'application/json'
    },
    body: body ? JSON.stringify(body) : undefined
  });
  if (!r.ok) throw new Error(`${method} ${p} -> ${r.status}`);
  return r.json();
}

const loadSeen = () => {
  try { return JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch { return {}; }
};

async function main() {
  // 1. Prefer the local radar: it corrects inflated broker labels and follows
  //    repost bots to the real upstream issue, which the edge worker does not.
  //    Fall back to the worker when the local scan is missing or partial.
  let all = [];
  let source = 'worker';
  const localPath = path.join(process.cwd(), 'data', 'bounties', 'last_run.json');
  try {
    const local = JSON.parse(fs.readFileSync(localPath, 'utf8'));
    if (local && Array.isArray(local.top) && local.top.length) {
      all = local.top.map(t => ({
        ev: t.ev, amount: t.amount, cash: t.cash, competition: t.competition,
        title: t.title, url: t.url
      }));
      source = 'local';
    }
  } catch { /* fall through to the worker */ }

  if (!all.length) {
    const res = await fetch(`${WORKER}/scan`, { headers: { accept: 'application/json' } });
    if (!res.ok) throw new Error(`scout /scan -> ${res.status}`);
    const data = await res.json();
    all = data.targets || [];
  }
  // The same target can arrive more than once (broker + search mirrors, or a
  // listing repeated with a stale, uncorrected amount), which produced
  // duplicate rows in the tracker table. Rank, then keep the highest-EV entry
  // per URL.
  const ranked = all.filter(t => t.ev >= THRESHOLD).sort((a, b) => b.ev - a.ev);
  const seenUrls = new Set();
  const top = ranked.filter(t => {
    const key = t.url || t.title;
    if (seenUrls.has(key)) return false;
    seenUrls.add(key);
    return true;
  });

  // 2. snapshot
  const dir = path.join(process.cwd(), 'data', 'bounties');
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  fs.writeFileSync(path.join(dir, `bounties_${stamp}.json`), JSON.stringify(top, null, 2));
  fs.writeFileSync(path.join(dir, 'latest.json'), JSON.stringify(top, null, 2));

  const summary = top.slice(0, 8).map(t =>
    `- EV ${t.ev} | $${t.amount} (cash ~$${t.cash}) | ${t.competition} competitors | ${t.title}`
  ).join('\n');
  console.log(`scanned ${all.length} (${source}), ${top.length} above EV ${THRESHOLD}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,
      `\n## Bounty radar (${new Date().toISOString()})\n\n${summary}\n`);
  }

  if (!TOKEN) return;

  // 3. keep a tracker issue current. Everything here is best-effort: the
  //    scan and the snapshot are the valuable output, so a missing label or a
  //    permissions problem must never fail the run.
  try {
    const [owner, repo] = REPO.split('/');
    const title = '🎯 Bounty targets (auto-tracked)';
    const body = [
      'Ranked by expected cash = (amount × cash-out ratio) ÷ (1 + competition).',
      'Amounts are corrected against the upstream issue — broker labels are often inflated.',
      '',
      '| EV | Amount | Cash-out | Comp. | Target |',
      '|---:|---:|---:|---:|---|',
      ...top.map(t => `| ${t.ev} | $${t.amount} | $${t.cash} | ${t.competition} | [${t.title.slice(0, 60)}](${t.url}) |`),
      '',
      '_Updated automatically on every radar run._'
    ].join('\n');

    let tracker = null;
    try {
      const open = await api(`/repos/${owner}/${repo}/issues?state=open&labels=bounty-target&per_page=5`);
      tracker = open.find(i => i.title === title);
    } catch (e) {
      console.log('tracker lookup skipped:', e.message);
    }

    if (!tracker) {
      try {
        await api(`/repos/${owner}/${repo}/labels`, 'POST', {
          name: 'bounty-target', color: '0e8a16', description: 'Ranked bounty targets'
        });
      } catch { /* label creation is optional */ }
      try {
        const created = await api(`/repos/${owner}/${repo}/issues`, 'POST', { title, body, labels: ['bounty-target'] });
        console.log('created tracker:', created.html_url);
      } catch (e) {
        console.log('tracker issue not created:', e.message);
      }
      return;
    }
    await api(`/repos/${owner}/${repo}/issues/${tracker.number}`, 'PATCH', { body });

    // 4. comment only on genuinely new targets
    const seen = loadSeen();
    const fresh = top.filter(t => !seen[t.url]);
    top.forEach(t => { seen[t.url] = { firstSeen: new Date().toISOString(), ev: t.ev }; });
    fs.mkdirSync(path.dirname(STATE), { recursive: true });
    fs.writeFileSync(STATE, JSON.stringify(seen, null, 2));

    if (fresh.length) {
      const msg = ['**New targets detected**', ''].concat(
        fresh.map(t => `- EV ${t.ev} · $${t.amount} (cash ~$${t.cash}) · ${t.competition} competitors → ${t.url}`)
      ).join('\n');
      await api(`/repos/${owner}/${repo}/issues/${tracker.number}/comments`, 'POST', { body: msg });
      console.log('commented:', fresh.length, 'new targets');
    }
  } catch (e) {
    console.log('tracker update skipped:', e.message);
  }
}

main().catch(e => { console.error('targets sync failed:', e.message); process.exit(1); });
