#!/usr/bin/env node
// Lets an outside process be the model. The trainer needs this: it samples replies itself so it can keep
// each reply's tokens and log-probabilities, while this process owns the games.
// One JSON object per line.
//   in:  {"type":"start","game":{id,block,panel,kingdom,seed,opponent,model_first},"options":{notebook,temperature,maxTokens,forecast}}
//        {"type":"reply","ask":<id>,"text":"..."}     {"type":"fail","ask":<id>,"message":"..."}
//   out: {"type":"ask","ask":<id>,"game":<id>,"messages":[...],"settings":{temperature,maxTokens}}
//        {"type":"result","game":<id>,"row":{...},"journal":[...]}     {"type":"error","game":<id>,"message":"..."}
// The parent sees only prompts built from the seat's legal view. Seeds stay in this process.
import { createInterface } from 'node:readline';
import { playGame } from '../src/notes-study.js';

const waiting = new Map();
let asks = 0;
const send = (message) => process.stdout.write(JSON.stringify(message) + '\n');

async function start({ game, options = {} }) {
  const complete = (messages, settings) => new Promise((resolve, reject) => {
    const ask = asks++;
    waiting.set(ask, { resolve, reject });
    send({ type: 'ask', ask, game: game.id, messages, settings });
  });
  try {
    const { row, journal } = await playGame(game, { complete, notebook: options.notebook ?? '', temperature: options.temperature,
      maxTokens: options.maxTokens, forecast: options.forecast === true });
    send({ type: 'result', game: game.id, row, journal });
  } catch (error) {
    send({ type: 'error', game: game.id, message: String(error?.message ?? error) });
  }
}

for await (const line of createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  let message;
  try { message = JSON.parse(line); } catch { send({ type: 'error', game: null, message: 'invalid_json' }); continue; }
  if (message.type === 'start') start(message);
  else if (message.type === 'reply' || message.type === 'fail') {
    const pending = waiting.get(message.ask);
    if (!pending) { send({ type: 'error', game: null, message: 'unknown_ask' }); continue; }
    waiting.delete(message.ask);
    if (message.type === 'reply') pending.resolve(String(message.text)); else pending.reject(new Error(String(message.message ?? 'model_failed')));
  } else send({ type: 'error', game: null, message: 'unknown_type' });
}
