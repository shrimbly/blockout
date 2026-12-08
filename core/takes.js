// Image mode takes: the images an image model made from the still camera's frame.
// They live next to the scene, in <scene folder>/images/takes.json, not in the scene doc, so undo and
// redo never drop a take or put one back to "generating". Pure functions, shared by the server and tests.

import { IMAGE_ASPECTS, IMAGE_MODELS, IMAGE_SIZES, normStill } from './doc.js';

/** A take's image, its blockout frame or a reference: a plain file name in the scene's images/ folder. */
export const TAKE_FILE = /^[a-z0-9][\w.-]*\.(png|jpe?g|webp)$/i;
const STATUS = ['pending', 'done', 'failed'];

function fileName(f, what) {
  const name = String(f || '').split(/[\\/]/).pop();
  if (!TAKE_FILE.test(name)) throw new Error(`${what} must be a png, jpg or webp file name, got ${JSON.stringify(f)}`);
  return name;
}

function find(takes, id) {
  const t = takes.find((x) => x.id === id);
  if (!t) throw new Error(`no take "${id}" (takes: ${takes.map((x) => x.id).join(', ') || 'none'})`);
  return t;
}

const takeNum = (id) => +(/^take-(\d+)$/.exec(id)?.[1] || 0);
/** The next take id: take-1, take-2 ... `last` is the highest number ever given out (kept in takes.json), so a
 *  deleted take's id is never given out again: a job still running for it can't fill a new take by mistake. */
export const nextTakeId = (takes, last = 0) => `take-${Math.max(last, 0, ...takes.map((t) => takeNum(t.id))) + 1}`;

/**
 * Apply one change to the list of takes and return { takes, result, last }. The input is left untouched.
 * last: the highest take number given out so far (pass it back in next time).
 *   { op: 'add', prompt, model?, size?, aspect?, camera?, frame?, refs?, request?, at? }  → { id }
 *   { op: 'add', capture: true, file, aspect?, camera?, width?, height? }  → { id }   (the live frame, saved as is)
 *   { op: 'update', id, file? | error? (unsent?) | status?, seen?, seed?, width?, height?, request? }
 *   { op: 'remove', id }
 */
export function applyTake(list, op, defaults = {}, last = 0) {
  const takes = JSON.parse(JSON.stringify(Array.isArray(list) ? list : []));
  if (op?.op === 'add') {
    const prompt = String(op.prompt || '').trim();
    // a capture is the live frame saved as it is (Capture in image mode): no prompt, no model, done at once
    const capture = !!op.capture;
    if (capture && !op.file) throw new Error('a capture needs its file');
    if (!prompt && !capture) throw new Error('a take needs a prompt');
    const id = op.id ? String(op.id) : nextTakeId(takes, last);
    // an explicit id must be the next one (take-N one above every number given out), so no id is ever used
    // twice and none can jump the counter ahead
    if (!/^take-[1-9]\d{0,5}$/.test(id)) throw new Error(`bad take id "${id}" (take ids are take-1 to take-999999)`);
    if (takes.some((t) => t.id === id)) throw new Error(`take "${id}" already exists`);
    if (takeNum(id) <= Math.max(last, 0, ...takes.map((t) => takeNum(t.id)))) throw new Error(`take "${id}" was used before`);
    if (id !== nextTakeId(takes, last)) throw new Error(`take "${id}" skips ahead: the next take is ${nextTakeId(takes, last)}`);
    const pick = (v, ok, d) => (ok(v) ? v : d);
    const take = {
      id, prompt,
      model: pick(op.model, (v) => !!IMAGE_MODELS[v], defaults.model || 'nano-banana-pro'),
      size: pick(op.size, (v) => IMAGE_SIZES.includes(v), defaults.size || '2K'),
      aspect: pick(op.aspect, (v) => IMAGE_ASPECTS.includes(v), defaults.aspect || '16:9'),
      status: 'pending',
      at: Number.isFinite(op.at) ? op.at : Date.now(),
    };
    if (op.camera) take.camera = normStill(op.camera);
    if (op.frame) take.frame = fileName(op.frame, 'frame');
    if (Array.isArray(op.refs) && op.refs.length) take.refs = op.refs.slice(0, 3).map((f) => fileName(f, 'reference'));
    if (op.request && !capture) take.request = String(op.request);
    if (capture) {
      Object.assign(take, { capture: true, status: 'done', file: fileName(op.file, 'file'), doneAt: take.at });
      for (const k of ['width', 'height']) if (Number.isFinite(+op[k]) && op[k] != null) take[k] = +op[k];
    }
    takes.push(take);
    return { takes, result: { id }, last: Math.max(last, takeNum(id)) };
  }
  if (op?.op === 'update') {
    const t = find(takes, op.id);
    // a done take keeps its image: a late failure or status change (a lost request marked failed, a retry
    // giving up) can't turn it back; only a new file replaces it
    if (t.status === 'done' && op.file == null && (op.error != null || op.status != null)) {
      op = { ...op }; delete op.error; delete op.status;
    }
    // unsent: the app lost the answer to its request and can't tell whether it arrived. The failure applies only
    // while no request has reached the take; a request arriving after it puts the take back to generating.
    if (op.unsent && t.request) { op = { ...op }; delete op.error; delete op.status; delete op.unsent; }
    if (op.request != null && t.unsent) { delete t.unsent; if (t.status === 'failed') { t.status = 'pending'; delete t.error; } }
    if (op.status != null) { if (!STATUS.includes(op.status)) throw new Error(`status must be ${STATUS.join(', ')}`); t.status = op.status; if (op.status !== 'failed') delete t.error; }
    if (op.file != null) { t.file = fileName(op.file, 'file'); t.status = 'done'; delete t.error; delete t.unsent; t.doneAt = Number.isFinite(op.at) ? op.at : Date.now(); }
    if (op.error != null) { t.error = String(op.error).slice(0, 300) || 'failed'; t.status = 'failed'; if (op.unsent) t.unsent = true; else delete t.unsent; }
    if (op.seen != null) { if (op.seen) t.seen = true; else delete t.seen; }
    if (op.request != null) t.request = String(op.request);
    for (const k of ['seed', 'width', 'height']) if (op[k] != null) { if (!Number.isFinite(+op[k])) throw new Error(`${k} must be a number`); t[k] = +op[k]; }
    return { takes, result: { id: t.id, status: t.status }, last };
  }
  if (op?.op === 'remove') {
    const t = find(takes, op.id);
    takes.splice(takes.indexOf(t), 1);
    return { takes, result: { id: t.id }, last };
  }
  throw new Error(`unknown take op ${JSON.stringify(op?.op)} (add, update, remove)`);
}

/** One line per take, for `canvas takes`. */
export function takeLine(t) {
  if (t.capture) return `${t.id}  ${t.file}  capture · ${t.aspect}${t.width ? ` · ${t.width} × ${t.height}` : ''}`;
  const state = t.status === 'done' ? (t.file || 'done') : t.status === 'failed' ? `failed: ${t.error || ''}` : 'generating';
  return `${t.id}  ${t.status === 'done' ? '' : '['}${state}${t.status === 'done' ? '' : ']'}  ${IMAGE_MODELS[t.model]?.label || t.model} · ${t.size} · ${t.aspect}  "${t.prompt.length > 70 ? `${t.prompt.slice(0, 69)}…` : t.prompt}"`;
}
