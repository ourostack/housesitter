// Preloaded into the installed command: its clock runs FAST times as fast from `DAY` hours ahead, and each look into a temp folder
// takes SLOW ms longer. Nothing else about the command changes.
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const { FAST, SLOW, DAY, ROOTS } = process.env, roots = ROOTS.split(':'), real = Date.now, began = real(), ahead = Number(DAY) * 3600000;
const now = () => Math.round(began + ahead + (real() - began) * Number(FAST)), Real = Date;
globalThis.Date = class extends Real { constructor(...a) { if (a.length) super(...a); else super(now()); } static now() { return now(); } };
const cell = new Int32Array(new SharedArrayBuffer(4)), ours = (p) => typeof p === 'string' && roots.some((r) => p.startsWith(`${r}/`));
for (const n of ['lstatSync', 'readdirSync']) { const was = fs[n]; fs[n] = (p, ...a) => { if (ours(p)) Atomics.wait(cell, 0, 0, Number(SLOW)); return was(p, ...a); }; }
syncBuiltinESMExports();
