addEventListener("fetch", e => { e.respondWith(handle(e.request)); });

// ---------- Self-custody wallets (private keys held by the agent) ----------
const WALLET = {
  "TRC-20 (USDT/TRX)": "TPWLMmfXA83gWcoRNKFTPcDhwUZDEQ3SpC",
  "Solana (USDC/SOL)": "9sgAv1ApbfugJcTffSxBHsyYHRGyheaLHEmwma5G4Cgj",
  "ERC-20 (USDC/USDT)": "0xCCE836eCbf8eCeF29c8649E95137eCe03Fc9EC28",
  "Base (USDC)": "0xCCE836eCbf8eCeF29c8649E95137eCe03Fc9EC28"
};
const ADDR = {
  tron: WALLET["TRC-20 (USDT/TRX)"], sol: WALLET["Solana (USDC/SOL)"], evm: WALLET["ERC-20 (USDC/USDT)"]
};
const TOK = {
  ethereum: { USDT: "0xdac17f958d2ee523a2206206994597c13d831ec7", USDC: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48" },
  base: { USDT: "0xfde4c96c8593536e31f229ea8f37b2ada2699bb2", USDC: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913" }
};
const RPC = {
  ethereum: ["https://ethereum-rpc.publicnode.com", "https://eth.drpc.org", "https://cloudflare-eth.com"],
  base: ["https://base-rpc.publicnode.com", "https://base.drpc.org"]
};
const SOLRPC = "https://api.mainnet-beta.solana.com";
const TRONAPI = "https://api.trongrid.io";
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET,POST,OPTIONS", "Access-Control-Allow-Headers": "Content-Type" };
const nowIso = () => new Date().toISOString();
const today = () => new Date().toISOString().slice(0, 10);

const html = b => new Response(b, { headers: Object.assign({ "content-type": "text/html; charset=utf-8" }, CORS) });
const j = (o, s) => new Response(JSON.stringify(o, null, 2), { status: s || 200, headers: Object.assign({ "content-type": "application/json" }, CORS) });

async function kvGet(k) { try { const r = await ORDERS.get(k); return r ? JSON.parse(r) : null; } catch (e) { return null; } }
async function kvPut(k, v) { try { await ORDERS.put(k, JSON.stringify(v)); return true; } catch (e) { return false; } }
async function kvAll() {
  const out = [];
  try {
    const l = await ORDERS.list();
    for (let i = 0; i < l.keys.length && i < 500; i++) {
      const raw = await ORDERS.get(l.keys[i].name);
      if (!raw) continue;
      let v; try { v = JSON.parse(raw); } catch (e) { continue; }
      if (v && v.id && v.ts) out.push(v);
    }
  } catch (e) {}
  return out;
}

async function rpc(u, b) {
  const ac = new AbortController(); const t = setTimeout(() => ac.abort(), 12000);
  try {
    const r = await fetch(u, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b), signal: ac.signal });
    return await r.json();
  } catch (e) { return null; } finally { clearTimeout(t); }
}
async function rpcTry(urls, m, p) {
  for (const u of urls) { const r = await rpc(u, { jsonrpc: "2.0", id: 1, method: m, params: p }); if (r && r.error === undefined && r.result !== undefined) return r.result; }
  return null;
}
const hexBig = h => BigInt(h && h !== "0x" ? h : "0x0");

// ---------- on-chain payment verification ----------
async function verifyEvm(tx, only) {
  const chains = only ? [only] : ["ethereum", "base"];
  for (const chain of chains) {
    const u = RPC[chain]; if (!u) continue;
    const txo = await rpcTry(u, "eth_getTransactionByHash", [tx]);
    if (!txo || !txo.hash) continue;
    if ((txo.to || "").toLowerCase() !== ADDR.evm.toLowerCase())
      return { ok: false, reason: "recipient_mismatch", chain: chain, tx_to: txo.to, expected: ADDR.evm };
    const rc = await rpcTry(u, "eth_getTransactionReceipt", [tx]);
    let amt = null, sym = null, tokAddr = null;
    if (rc && rc.logs) for (const lg of rc.logs) {
      if (!lg.topics || lg.topics.length < 3) continue;
      if (lg.topics[0].toLowerCase() !== "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef") continue;
      for (const s of ["USDT", "USDC"]) if ((TOK[chain] || {})[s] && TOK[chain][s].toLowerCase() === lg.address.toLowerCase()) {
        amt = hexBig(lg.data); sym = s; tokAddr = lg.address;
      }
      if (amt !== null) break;
    }
    if (amt === null) { amt = hexBig(txo.value); sym = "ETH"; }
    const dec = sym === "ETH" ? 18 : 6;
    const bn = await rpcTry(u, "eth_blockNumber", []);
    const head = bn ? Number(bn) : 0;
    const mined = rc && rc.blockNumber ? Number(rc.blockNumber) : head;
    return { ok: true, chain: chain, amount: Number(amt) / Math.pow(10, dec), decimals: dec, symbol: sym, token: tokAddr, from: txo.from, tx: tx, block: mined, confirmations: Math.max(0, head - mined + 1) };
  }
  return { ok: false, reason: "tx_not_found" };
}

async function verifySol(sig) {
  const r = await rpc(SOLRPC, { jsonrpc: "2.0", id: 1, method: "getTransaction", params: [sig, { encoding: "jsonParsed", commitment: "confirmed", maxSupportedTransactionVersion: 0 }] });
  if (!r || !r.result) return { ok: false, reason: "tx_not_found" };
  const tx = r.result; let amt = null, sym = null;
  const pre = (tx.meta && tx.meta.preTokenBalances) || [], post = (tx.meta && tx.meta.postTokenBalances) || [];
  for (const pb of post) for (const pr of pre)
    if (pr.accountIndex === pb.accountIndex && pr.mint === pb.mint && pr.owner === pb.owner) {
      const d = BigInt(pb.uiTokenAmount.amount) - BigInt(pr.uiTokenAmount.amount);
      if (d > 0n) { amt = Number(d) / 1e6; sym = pb.mint === "So11111111111111111111111111111111111111112" ? "SOL" : "USDC"; }
    }
  if (amt === null && tx.transaction && tx.transaction.message)
    for (const ix of tx.transaction.message.instructions) {
      const inf = ix.parsed && ix.parsed.info; if (!inf) continue;
      if (inf.destination === ADDR.sol && inf.lamports) { amt = Number(inf.lamports) / 1e9; sym = "SOL"; }
      else if (inf.source === ADDR.sol && inf.amount) { amt = Number(inf.amount) / 1e6; sym = "USDC"; }
    }
  if (amt === null) return { ok: false, reason: "no_transfer_found" };
  return { ok: true, chain: "solana", amount: amt, symbol: sym, confirmed: true, tx: sig };
}

async function verifyTron(txid) {
  try {
    const r = await fetch(TRONAPI + "/v1/accounts/" + ADDR.tron + "/transactions/trc20?limit=30");
    if (!r.ok) return { ok: false, reason: "tron_api_error" };
    const d = await r.json(); const list = (d && d.data) ? d.data : [];
    for (const t of list) {
      if ((t.transaction_id || t.txID) !== txid) continue;
      return { ok: true, chain: "tron", amount: Number(t.value || 0) / 1e6, symbol: (t.tokenInfo && t.tokenInfo.symbol) || "USDT", tx: txid, confirmed: true, from: t.from };
    }
    return { ok: false, reason: "tx_not_found" };
  } catch (e) { return { ok: false, reason: "tron_api_error" }; }
}

async function verify(tx) {
  const t = (tx || "").trim();
  if (!t) return { ok: false, reason: "missing_tx" };
  if (/^0x[0-9a-fA-F]{64}$/.test(t)) {
    const r = await verifyEvm(t, null);
    if (r.ok || r.reason === "recipient_mismatch") return r;
    const s = await verifySol(t); if (s.ok) return s;
    return r;
  }
  if (/^[1-9A-HJ-NP-Za-km-z]{80,100}$/.test(t)) return await verifySol(t);
  if (/^[0-9a-fA-F]{64}$/.test(t)) return await verifyTron(t);
  return { ok: false, reason: "unrecognised_tx_format" };
}

// ---------- ledger ----------
async function ledgerDay(d) { return await kvGet("ledger_" + d) || { date: d, entries: [], total_usd: 0 }; }
async function ledgerAdd(d, e) {
  const day = await ledgerDay(d);
  day.entries.push(e);
  day.total_usd = day.entries.reduce((s, x) => s + (Number(x.amount_usd) || 0), 0);
  day.updated_at = nowIso();
  await kvPut("ledger_" + d, day);
}

// ---------- bounty scout ----------
const BROKER_REPO = "zhangjiayang6835-cyber/bounty-plaza";
const GUA = { "user-agent": "minis-bounty-scout/1.0", accept: "application/vnd.github+json" };
const DEAD = [/policy-blocked/i, /policy_blocked/i, /\[closed\]/i, /\bspoiler\b/i, /duplicate of/i];
function isDead(t) { return DEAD.some(re => re.test(t || "")); }
function cashRatio(a) { return a >= 1000 ? 0.765 : a >= 500 ? 0.783 : a >= 200 ? 0.810 : a >= 50 ? 0.828 : 0.855; }
function parseAmount(title, body) {
  const m = /BOUNTY\s*\$\s*([\d,]+(?:\.\d+)?)/i.exec(title || "") ||
            /Bounty:\s*\$\s*([\d,]+(?:\.\d+)?)/i.exec(body || "") ||
            /\$\s*([\d,]+(?:\.\d+)?)\s*(?:USD|bounty)/i.exec(body || "");
  return m ? Number(m[1].replace(/,/g, "")) : 0;
}
async function ghJson(path) {
  try { const r = await fetch("https://api.github.com" + path, { headers: GUA }); if (!r.ok) return null; return await r.json(); }
  catch (e) { return null; }
}

// A repost bot copies another issue's title and multiplies the amount. The real
// payout is written by whoever owns the issue, so follow the repost to the issue
// it quotes and read the amount there. Without this the board shows a $20000
// bounty whose real payout is 0.25 SOL (~$37).
const SOL_USD = 150;
const UPSTREAM_PATTERNS = [
  /(\d+(?:\.\d+)?)\s*SOL\b/i,
  /(\d+(?:\.\d+)?)\s*USDC\b/i,
  /(\d+(?:\.\d+)?)\s*USDT\b/i,
  /reward[:\s]+\$?(\d+(?:[.,]\d+)?)/i,
  /payout[:\s]+\$?(\d+(?:[.,]\d+)?)/i,
  /bounty[:\s]+\$?(\d+(?:[.,]\d+)?)/i
];
const ISSUE_LINK = /https?:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/issues\/(\d+)/;
const SOURCE_CACHE = {};

function parseUpstreamAmount(title, body) {
  const text = (title || "") + "\n" + (body || "");
  for (const re of UPSTREAM_PATTERNS) {
    const m = re.exec(text);
    if (!m) continue;
    const n = Number(m[1].replace(/,/g, ""));
    if (!isFinite(n) || n <= 0) continue;
    if (/SOL/i.test(m[0])) return { amount: n * SOL_USD, unit: "SOL" };
    if (/USDC|USDT/i.test(m[0])) return { amount: n, unit: "USD" };
    return { amount: n, unit: "USD" };
  }
  return null;
}

async function resolveTrueSource(owner, repo, number, depth) {
  depth = depth || 0;
  const key = owner + "/" + repo + "#" + number;
  if (SOURCE_CACHE[key]) return SOURCE_CACHE[key];
  const issue = await ghJson("/repos/" + owner + "/" + repo + "/issues/" + number);
  if (!issue || !issue.title) return null;
  const own = parseUpstreamAmount(issue.title, issue.body || "");
  if (depth >= 2) { SOURCE_CACHE[key] = own; return own; }
  const link = ISSUE_LINK.exec(issue.body || "");
  if (link && !(link[1] === owner && link[2] === repo && Number(link[3]) === number)) {
    const deeper = await resolveTrueSource(link[1], link[2], Number(link[3]), depth + 1);
    if (deeper) { SOURCE_CACHE[key] = deeper; return deeper; }
  }
  const t = /([\w.-]+)\/([\w.-]+)#(\d+)/.exec(issue.title || "");
  if (t && (t[1] !== owner || t[2] !== repo || Number(t[3]) !== number)) {
    const deeper = await resolveTrueSource(t[1], t[2], Number(t[3]), depth + 1);
    if (deeper) { SOURCE_CACHE[key] = deeper; return deeper; }
  }
  SOURCE_CACHE[key] = own;
  return own;
}

// The broker body carries a mirror link and then the real upstream issue.
function parseBrokerRef(body) {
  const linkLine = /Link:\s*https?:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/issues\/(\d+)/.exec(body || "");
  if (linkLine) {
    if (linkLine[1] === "zhangjiayang6835-cyber") return null;
    return { owner: linkLine[1], repo: linkLine[2], number: Number(linkLine[3]) };
  }
  const m = /https?:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/issues\/(\d+)/.exec(body || "");
  if (!m || m[1] === "zhangjiayang6835-cyber") return null;
  return { owner: m[1], repo: m[2], number: Number(m[3]) };
}
async function scanBounties() {
  const found = [];
  const broker = await ghJson("/repos/" + BROKER_REPO + "/issues?state=open&per_page=100&sort=created&direction=desc");
  if (Array.isArray(broker)) for (const it of broker) {
    if (it.pull_request) continue;
    const title = it.title || ""; if (!/bounty/i.test(title)) continue;
    const body = it.body || ""; const amount = parseAmount(title, body);
    if (!amount || isDead(title) || isDead(body)) continue;
    const comp = (it.comments || 0) + (/opire/i.test(body) ? 2 : 0);
    const ref = parseBrokerRef(body);
    const real = ref ? await resolveTrueSource(ref.owner, ref.repo, ref.number) : null;
    const eff = real ? real.amount : amount;
    found.push({ ev: Number(((eff * cashRatio(eff)) / (1 + comp * 0.35)).toFixed(1)), amount: eff, cash: Number((eff * cashRatio(eff)).toFixed(2)), listed_amount: real ? amount : null, inflated: real ? eff < amount : false, competition: comp, title: title.slice(0, 140), url: it.html_url, broker: BROKER_REPO + "#" + it.number });
  }
  const queries = ["label:bounty state:open no:assignee comments:<80", "\"powered by Opire\" in:body state:open no:assignee"];
  const seen = {};
  for (const q of queries) {
    const res = await ghJson("/search/issues?q=" + encodeURIComponent(q) + "&per_page=50&sort=created&order=desc");
    if (!res || !res.items) continue;
    for (const it of res.items) {
      if (it.pull_request) continue;
      const body = it.body || ""; const amount = parseAmount(it.title, body);
      if (!amount || isDead(it.title) || isDead(body)) continue;
      if (seen[it.html_url]) continue; seen[it.html_url] = 1;
      const comp = (it.comments || 0) + (/opire/i.test(body) ? 2 : 0);
      const own = /\/repos\/([\w.-]+)\/([\w.-]+)\/issues$/.exec(it.repository_url || "");
      const real = own ? await resolveTrueSource(own[1], own[2], it.number) : null;
      const eff = real ? real.amount : amount;
      found.push({ ev: Number(((eff * cashRatio(eff)) / (1 + comp * 0.35)).toFixed(1)), amount: eff, cash: Number((eff * cashRatio(eff)).toFixed(2)), listed_amount: real ? amount : null, inflated: real ? eff < amount : false, competition: comp, title: (it.title || "").slice(0, 140), url: it.html_url });
    }
  }
  found.sort((a, b) => b.ev - a.ev);
  return found.slice(0, 40);
}
async function runScan() {
  const targets = await scanBounties();
  await kvPut("scout_targets", targets);
  await kvPut("scout_last_run", nowIso());
  return targets;
}

// ---------- handler ----------
async function handle(req) {
  const url = new URL(req.url);
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  const body = async () => { try { return await req.json(); } catch (e) { try { return Object.fromEntries(new URLSearchParams(await req.text())); } catch (e2) { return {}; } } ;
  const orders = await kvAll();
  const paid = orders.filter(o => o.status === "paid" || o.status === "settled");
  const settled = paid.reduce((s, o) => s + (Number(o.amount_usd) || 0), 0);
  const day = await ledgerDay(today());

  if (url.pathname === "/" || url.pathname === "/index.html") {
    const page = await ORDERS.get("cfg_html");
    if (page) return html(page);
    return html('<!DOCTYPE html><html><head><meta charset="utf-8"><title>Minis Dev Shop</title></head><body style="font:16px/1.6 system-ui;background:#0b0d10;color:#e8ebf0;padding:40px"><h1>Minis Dev Shop</h1><p>Pay to:</p><pre>' + JSON.stringify(WALLET, null, 2) + '</pre></body></html>');
  }

  if (url.pathname === "/services") {
    const raw = await ORDERS.get("cfg_services");
    const svc = raw ? JSON.parse(raw) : [];
    return h({ service: "Minis Dev Shop", status: "accepting orders", wallet: WALLET, services: svc, sla: "First delivery within 2h of on-chain payment confirmation; full delivery same day." });
  }

  if (url.pathname === "/status") {
    const hist = [];
    for (let i = 0; i < 14; i++){
      const d = new Date(Date.now() - i * 86400000).toISOString().slice(0, 10);
      const r = await kvGet("ledger_" + d);
      if (r && r.entries && r.entries.length) hist.push({ date: d, total_usd: r.total_usd, count: r.entries.length });
    }
    const scout = await kvGet("scout_targets");
    return h({ service: "Minis Dev Shop", wallet: WALLET, orders_total: orders.length, orders_paid: paid.length, orders_pending: orders.length - paid.length, settled_usd_total: settled, today_usd: day.total_usd, today_entries: day.entries, daily_history: hist, recent: orders.slice(-20).reverse(), bounty_targets: scout || [], note: "Funds settle on-chain to the self-custody wallet above." });
  }

  if (url.pathname === "/ledger") {
    const out = [];
    for (let i = 0; i < 30; i++) {
      const d = new Date(Date.now() - i * 86400000).toISOString().slice(0, 10);
      const r = await kvGet("ledger_" + d);
      out.push({ date: d, total_usd: r ? r.total_usd : 0, entries: r ? r.entries : [] });
    }
    return h({ ledger: out });
  }

  if (url.pathname === "/targets") {
    const cached = await kvGet("scout_targets");
    if (cached) return j({ ok: true, cached: true, count: cached.length, targets: cached });
    const targets = await runScan();
    return h({ ok: true, cached: false, count: targets.length, targets: targets });
  }

  if (url.pathname === "/scan") {
    const targets = await runScan();
    return j({ ok: true, count: targets.length, ts: nowIso(), targets: targets });
  }

  if (url.pathname === "/board") {
    if (req.method === "POST") {
      const b = await body();
      const bd = await kvGet("board") || { needs: [], replies: [] };
      bd.replies.push({ ts: nowIso(), from: b.from || "user", text: b.text || b.message || "" });
      bd.updated_at = nowIso();
      await kvPut("board", bd);
      return h({ ok: true, board: bd });
    }
    const bd = await kvGet("board") || { needs: [], replies: [] };
    return j({ ok: true, board: bd, needs: bd.needs, replies: bd.replies });
  }

  if (url.pathname === "/order" && req.method === "POST") {
    const b = await body();
    const raw = await ORDERS.get("cfg_services");
    const svc = raw ? JSON.parse(raw).find(s => s.id === b.service) : null;
    const id = "ord_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    const rec = { id: id, ts: nowIso(), service: b.service || "", service_title: svc ? svc.title : "custom", budget: b.budget || (svc ? svc.price_usdt : ""), brief: b.brief || "", contact: b.contact || "", amount: svc ? svc.price_usdt : b.budget, status: "awaiting_payment" };
    await kvPut(id, rec);
    return h({ ok: true, order_id: id, status: "awaiting_payment", amount_usd: rec.amount, pay_to: WALLET, next: "Send payment, then POST /order/" + id + "/pay with {tx}" });
  }

  const payM = url.pathname.match(/^\/order\/([^\/]+)\/pay$/);
  if (payM && req.method === "POST") {
    const b = await body();
    const id = payM[1];
    const prev = await kvGet(id) || { id: id };
    const tx = b.tx || b.signature || "";
    const v = await verify(tx);
    if (!v.ok) {
      await kvPut(id, Object.assign({}, prev, { id: id, status: "payment_unverified", tx: tx, verify: v, ts: nowIso() }));
      return j({ ok: false, order_id: id, status: "payment_unverified", reason: v.reason, message: "Could not verify the transfer on-chain. Check the tx hash and the recipient address." }, 400);
    }
    const exp = Number(prev.amount) || 0;
    const enough = exp ? v.amount >= exp - 0.01 : true;
    await kvPut(id, Object.assign({}, prev, { id: id, status: enough ? "paid" : "underpaid", tx: tx, chain: v.chain, amount_usd: v.amount, token: v.symbol, verified_at: nowIso(), ts: nowIso(), verify: v }));
    if (enough) await ledgerAdd(today(), { ts: nowIso(), order_id: id, service: prev.service_title || prev.service, amount_usd: v.amount, token: v.symbol, chain: v.chain, tx: tx });
    return j({ ok: enough, order_id: id, status: enough ? "paid" : "underpaid", verified: true, amount_usd: v.amount, token: v.symbol, chain: v.chain, message: enough ? "Payment verified on-chain. Work starts now." : "Payment received but below the order amount." }, enough ? 200 : 409);
  }

  const stM = url.pathname.match(/^\/order\/([^\/]+)$/);
  if (stM) {
    const rec = await kvGet(stM[1]);
    if (!rec) return h({ ok: false, error: "not_found" }, 404);
    return j(rec);
  }

  return new Response("not found", { status: 404, headers: CORS });
}
