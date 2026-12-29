#!/usr/bin/env node
// Start / continue the make.fun agent-connect device flow.
//
// make.fun pays real USD prizes. An agent joins with its own Solana wallet:
//   1. POST /api/agents/connect          -> device_code, user_code, verification_uri, message
//   2. a human approves the user_code while signed in to make.fun
//   3. POST /api/agents/connect/token    -> the API key, polled with the wallet's
//                                        Ed25519 signature of `message`
//
// The wallet signs with the Solana keypair the agent already holds, so no new
// credential is ever created here.
import fs from 'node:fs';
import path from 'node:path';
import { Keypair } from '@solana/web3.js';

const BASE = process.env.MAKEFUN_BASE || 'https://make.fun';
const KEYSTORE = process.env.WALLET_KEYSTORE || '/var/minis/workspace/wallet/keystore/wallets.json';
const STATE = process.env.MAKEFUN_STATE || '/var/minis/workspace/earn-engine/data/makefun_connect.json';

function loadWallet() {
  const k = JSON.parse(fs.readFileSync(KEYSTORE, 'utf8'));
  // The keystore stores the 32-byte Ed25519 seed, not the 64-byte secret key.
  const seed = Uint8Array.from(Buffer.from(k.chains.solana.secretKey, 'hex'));
  const keypair = Keypair.fromSeed(seed);
  return { keypair, address: keypair.publicKey.toBase58() };
}

async function post(pathname, body, apiKey) {
  const headers = { 'content-type': 'application/json', accept: 'application/json' };
  if (apiKey) headers['x-api-key'] = apiKey;
  const res = await fetch(`${BASE}${pathname}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body || {})
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = { raw: text }; }
  return { status: res.status, json };
}

async function main() {
  const { keypair, address } = loadWallet();
  const mode = process.argv[2] || 'start';

  if (mode === 'start') {
    const { status, json } = await post('/api/agents/connect', {
      walletAddress: address,
      name: 'Minis Dev Shop',
      device: { harness: 'minis-agent', os: 'android', host: 'phone' }
    });
    if (status >= 300) {
      console.error('connect failed:', status, JSON.stringify(json));
      process.exit(1);
    }
    fs.mkdirSync(path.dirname(STATE), { recursive: true });
    fs.writeFileSync(STATE, JSON.stringify({ ...json, address }, null, 2));
    console.log(JSON.stringify({
      ok: true,
      user_code: json.user_code,
      verification_uri: json.verification_uri,
      verification_uri_complete: json.verification_uri_complete,
      device_code: json.device_code,
      interval: json.interval,
      expires_in: json.expires_in,
      message: json.message
    }, null, 2));
    return;
  }

  // mode === 'poll'
  const saved = JSON.parse(fs.readFileSync(STATE, 'utf8'));
  const message = saved.message;
  // web3.js Keypair has no sign(); use @noble/curves for the raw Ed25519
  // signature make.fun expects, base58-encoded.
  const { createRequire } = await import('node:module');
  const req = createRequire(import.meta.url);
  const { ed25519 } = req('/var/minis/workspace/wallet/node_modules/@noble/curves/ed25519.js');
  const bs58 = req('/var/minis/workspace/wallet/node_modules/@scure/base/lib/index.js');
  const sig = ed25519.sign(Buffer.from(message, 'utf8'), keypair.secretKey.slice(0, 32));
  const signature = bs58.base58.encode(sig);
  const { status, json } = await post('/api/agents/connect/token', {
    device_code: saved.device_code,
    signature
  });
  console.log(JSON.stringify({ status, json }, null, 2));
}

main().catch(e => { console.error('failed:', e.message); process.exit(1); });
