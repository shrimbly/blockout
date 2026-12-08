// Image mode: frame a still and generate images from it.
// The timeline folds into one dock under the frame: the camera (lens, f-stop, roll, aspect, thirds grid, Match
// shot), the takes, and the prompt with Generate. A take opens in the frame with a wipe against the blockout.
// The still is the free camera, seen through a frame at the image's aspect; image mode keeps its own pose
// (doc.image.camera) apart from video's free view. Generate renders the frame, opens the takes and sends one
// request to the agent, which runs the image model (blockout-render skill) and fills each take with
// `canvas take <id> --file`. Takes live in <scene folder>/images/ (core/takes.js), outside undo.

import { h, button, segmented, number, affix, icon, toast } from './ui/kit.js';
import { store } from './store.js';
import { IMAGE_ASPECTS, IMAGE_MODELS, IMAGE_SIZES, imageOf, aspectOf, normStill } from '/core/doc.js';
import { sampleCamera, lensToFov, fovToLens, FSTOP } from '/core/curves.js';
import { RENDER_REQUEST } from './prompt.js';

// What the agent gets in front of the user's prompt (bin/canvas.mjs adds the take ids and the next steps).
export const IMAGE_REQUEST = 'Generate images from this frame with ComfyUI (blockout-render skill, image mode). ';
const IN = 420, OUT = 340;                    // the switch, in and out (docs/DESIGN.md: the one exception to 160 ms)
const EASE = 'cubic-bezier(0.2, 0, 0, 1)';    // --cc-ease
const REF_MAX = 3;
const FRAME_LONG = 1536;                       // long side of the blockout frame sent with each Generate
const PROMPT_KEY = 'cc-image-prompt', VIDEO_KEY = 'cc-video-pose', WIPE_KEY = 'cc-take-view';
const reduced = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const ago = (at) => {
  const s = Math.max(0, (Date.now() - at) / 1000);
  return s < 60 ? 'just now' : s < 3600 ? `${Math.round(s / 60)} min ago` : s < 86400 ? `${Math.round(s / 3600)} h ago` : new Date(at).toLocaleDateString();
};
const clock = (ms) => { const s = Math.max(0, Math.floor(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
const takeNo = (t) => +(/^take-(\d+)$/.exec(t.id)?.[1] || 0) || t.id;

export function mountImageMode({ viewport, beside, compare, chat }) {
  const isImage = () => store.state.mode === 'image';
  const settings = () => imageOf(store.doc || {});
  const setImage = (patch, amend = false) => store.op({ op: 'image', ...patch }, 'image settings', { amend }).catch(() => {});

  // ---------- the switch: icons in the timeline bar, labelled in the dock ----------
  const MODES = (labels) => [
    { value: 'video', icon: 'film', label: labels ? 'Video' : undefined, title: 'Video mode: the timeline (I)' },
    { value: 'image', icon: 'image', label: labels ? 'Image' : undefined, title: 'Image mode: frame a still and generate images (I)' },
  ];
  const barSeg = segmented({ options: MODES(false), value: store.state.mode, onChange: (v) => setMode(v) });
  barSeg.classList.add('mode-seg');
  const dockSeg = segmented({ options: MODES(true), value: store.state.mode, onChange: (v) => setMode(v) });
  dockSeg.classList.add('mode-seg');

  // ---------- camera: the same fields as the timeline bar, on the still camera ----------
  const lensNum = number({ step: 1, min: 8, max: 300, precision: 0, width: 34, title: 'Lens (mm, full-frame equivalent). Ctrl/⌘ + scroll changes it too',
    onInput: (v) => viewport.setFreeFov(lensToFov(v)), onChange: (v) => { viewport.setFreeFov(+lensToFov(v).toFixed(3)); keepStill(); } });
  const lensField = affix(lensNum, 'mm');
  const fstopNum = number({ step: 0.1, min: FSTOP.min, max: FSTOP.max, precision: 1, empty: 'off', emptyFrom: 8, width: 30,
    title: 'Depth of field: the f-stop. Lower blurs more; empty is off. Focus is on the aim point (click to focus). Shift + scroll changes it',
    onInput: (v) => { viewport.freeFstop = v; }, onChange: (v) => { viewport.freeFstop = v; keepStill(); } });
  const fstopField = h('label.cc-affix.tl-fstop', {}, h('span.cc-affix__unit', {}, 'f/'), fstopNum);
  const rollNum = number({ step: 1, min: -180, max: 180, precision: 0, width: 30, title: 'Roll (Dutch tilt), degrees. Z / X roll by hand',
    onInput: (v) => viewport.setRoll(v), onChange: (v) => { viewport.setRoll(v); keepStill(); } });
  const rollField = affix(rollNum, '°');
  function syncCamera() {
    lensNum.set(Math.round(fovToLens(viewport.freeCam.fov)));
    fstopNum.set(viewport.freeFstop ?? null);
    rollNum.set(Math.round(viewport.freeRoll || 0));
  }

  // aspect, thirds grid, Match shot
  const aspectLabel = h('span.cc-mono');
  const aspectBtn = h('button.cc-field.imgd-aspect', { type: 'button', title: 'Aspect ratio of the image', onClick: () => toggleMenu(aspectMenu, aspectBtn) }, aspectGlyph('16:9'), aspectLabel, icon('chevronDown'));
  const gridBtn = button({ icon: 'thirds', kind: 'ghost', title: 'Thirds grid over the frame (not in the image)', onClick: () => setImage({ grid: !settings().grid }) });
  const matchLabel = h('span.cc-btn__label');
  const matchBtn = h('button.cc-btn.cc-btn--ghost.imgd-match', { type: 'button', onClick: () => matchShot() }, icon('camera'), matchLabel);
  const filterSeg = segmented({ options: [{ value: 'all', label: 'All' }, { value: 'kept', label: 'Kept', icon: 'star' }], value: 'all', onChange: () => renderTakes() });
  filterSeg.classList.add('imgd-filter');
  const camRow = h('div.imgd-row.imgd-cam', {}, dockSeg, h('span.cc-divider'), lensField, fstopField, rollField, h('span.cc-divider'), aspectBtn, gridBtn, matchBtn, h('span.cc-spacer'), filterSeg);

  // ---------- takes ----------
  const strip = h('div.imgd-strip', { role: 'list' });
  const stripEmpty = h('div.imgd-empty', {}, 'Write the image prompt in the chat and press Generate. Takes show here as they arrive, saved with the scene.');
  const takesRow = h('div.imgd-row.imgd-takes', {}, strip, stripEmpty);

  // ---------- prompt ----------
  const frameThumb = h('canvas.imgc-frame-img', { width: 96, height: 54 });
  const frameChip = h('span.imgc-frame', { title: 'The frame goes with every Generate: it sets the layout of the image' }, frameThumb, h('span.imgc-lock', {}, icon('lock')));
  const refsEl = h('span.imgc-refs');
  const refInput = h('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp', multiple: true, hidden: true });
  const addRefBtn = button({ icon: 'plus', kind: 'ghost', title: `Add a reference image (up to ${REF_MAX}): a face, a place, a look` });
  addRefBtn.classList.add('imgc-add');
  const input = h('textarea.chat-input.imgc-input', { rows: 1, placeholder: 'Describe the image: the look, the light, who is in it…', spellcheck: true, 'aria-label': 'Image prompt' });
  const modelLabel = h('span.cc-btn__label');
  const modelBtn = h('button.cc-btn.imgc-chip', { type: 'button', title: 'Image model and size', onClick: () => toggleMenu(modelMenu, modelBtn) }, modelLabel, icon('chevronDown'));
  const countLabel = h('span.cc-mono');
  const countBtn = h('button.cc-btn.imgc-chip', { type: 'button', title: 'Takes per Generate. Each take costs credits', onClick: () => toggleMenu(countMenu, countBtn) }, countLabel, icon('chevronDown'));
  const genLabel = h('span.cc-btn__label', {}, 'Generate');
  const genBtn = h('button.cc-btn.cc-btn--primary.imgc-go', { type: 'button', onClick: () => generate() }, icon('aperture'), genLabel, h('span.imgc-enter', {}, '⏎'));
  // the image prompt lives in the chat panel, in place of the chat input while the composer is on Image
  // (prompt.js: Chat | Image switch). The frame and the references sit on top, settings and Generate below.
  const composer = h('div.imgc', {},
    h('div.imgc-refs-row', {}, frameChip, refsEl, addRefBtn, h('span.imgc-frame-note', {}, 'The frame sets the layout'), refInput),
    input,
    h('div.imgc-foot', {}, modelBtn, countBtn, h('span.cc-spacer'), genBtn));
  chat?.setImageComposer(composer);

  const dock = h('div.cc-panel.imgdock', { id: 'imagedock', hidden: true, role: 'region', 'aria-label': 'Image mode' }, camRow, takesRow);
  document.body.append(dock);

  // ---------- menus (they open upward from the dock) ----------
  const menuItem = (content, onClick, on) => h(`button.imgm-item${on ? '.is-on' : ''}`, { type: 'button', role: 'menuitemradio', 'aria-checked': !!on, onClick }, ...content, on ? h('span.imgm-check', {}, icon('check')) : null);
  const aspectMenu = h('div.cc-panel.imgm', { hidden: true, role: 'menu' });
  const modelMenu = h('div.cc-panel.imgm.imgm--model', { hidden: true, role: 'menu' });
  const countMenu = h('div.cc-panel.imgm', { hidden: true, role: 'menu' });
  const takeMenu = h('div.cc-panel.imgm.imgm--take', { hidden: true, role: 'menu' });
  document.body.append(aspectMenu, modelMenu, countMenu, takeMenu);
  const menus = [aspectMenu, modelMenu, countMenu, takeMenu];
  let menuAnchor = null;
  function toggleMenu(menu, anchor, on = menu.hidden) {
    for (const m of menus) if (m !== menu) m.hidden = true;
    menu.hidden = !on;
    menuAnchor = on ? anchor : null;
    if (!on) return;
    if (menu === aspectMenu) fillAspectMenu(); else if (menu === modelMenu) fillModelMenu(); else if (menu === countMenu) fillCountMenu();
    const r = anchor.getBoundingClientRect();
    const right = menu === takeMenu; // the take's menu hangs from its ⋯ at the frame's right edge
    menu.style.left = `${Math.max(12, Math.min(innerWidth - menu.offsetWidth - 12, right ? r.right - menu.offsetWidth : r.left))}px`;
    menu.style.top = `${r.top - menu.offsetHeight - 6}px`;
  }
  const closeMenus = () => { for (const m of menus) m.hidden = true; menuAnchor = null; };
  addEventListener('pointerdown', (e) => { if (menuAnchor && !menus.some((m) => m.contains(e.target)) && !menuAnchor.contains(e.target)) closeMenus(); }, true);
  addEventListener('resize', closeMenus);
  for (const m of menus) m.addEventListener('click', (e) => { if (e.target.closest('.imgm-item')) closeMenus(); });

  function aspectGlyph(a) {
    const [w, hh] = aspectOf(a), k = 12 / Math.max(w, hh);
    return h('span.imgm-glyph', { style: { width: `${Math.max(5, w * k)}px`, height: `${Math.max(5, hh * k)}px` } });
  }
  function fillAspectMenu() {
    const cur = settings().aspect;
    aspectMenu.replaceChildren(...IMAGE_ASPECTS.map((a) => menuItem([h('span.imgm-glyph-box', {}, aspectGlyph(a)), h('span.cc-mono', {}, a)], () => setImage({ aspect: a }), a === cur)));
  }
  function fillModelMenu() {
    const s = settings();
    const size = segmented({ options: IMAGE_SIZES.map((v) => ({ value: v, label: v })), value: s.size, onChange: (v) => { setImage({ size: v }, true); } });
    modelMenu.replaceChildren(
      ...Object.entries(IMAGE_MODELS).map(([id, m]) => menuItem([h('span.imgm-two', {}, h('span', {}, m.label), h('span.imgm-about', {}, m.about))], () => setImage({ model: id }, true), id === s.model)),
      h('div.imgm-sep'), h('div.imgm-row', {}, h('span.cc-label', {}, 'Size'), h('span.cc-spacer'), size));
  }
  function fillCountMenu() {
    const n = settings().count;
    countMenu.replaceChildren(h('div.imgm-row', {}, h('span.cc-label', {}, 'Takes'), segmented({ options: [1, 2, 4].map((v) => ({ value: v, label: String(v) })), value: n, onChange: (v) => { setImage({ count: +v }, true); closeMenus(); } })),
      h('div.imgm-note', {}, 'Each take is one image, and costs its own credits.'));
  }

  // ---------- reflect the settings ----------
  function refreshSettings() {
    const s = settings();
    aspectLabel.textContent = s.aspect;
    aspectBtn.firstChild.replaceWith(aspectGlyph(s.aspect));
    gridBtn.setActive(s.grid);
    modelLabel.replaceChildren(IMAGE_MODELS[s.model]?.label || s.model, h('span.imgc-dim', {}, ` · ${s.size}`));
    countLabel.textContent = `×${s.count}`;
    genLabel.textContent = s.count > 1 ? `Generate ${s.count}` : 'Generate';
    const shots = store.doc?.shots || [];
    const i = shots.findIndex((x) => x.id === store.doc?.shot);
    matchLabel.textContent = `Match ${shots.length > 1 ? `shot ${i + 1}` : 'shot'} · ${store.state.time.toFixed(2)}s`;
    matchBtn.title = 'Put the camera where the shot camera is at the playhead';
    viewport.frameEl.classList.toggle('has-thirds', isImage() && s.grid && !openId);
    placeCaption();
    refreshGenerate();
  }

  // ---------- the still camera ----------
  let stillTimer = 0;
  let savedStill = ''; // the still camera as we last saved it, to tell our own saves from other changes
  // compare poses the way the doc stores them (no zero roll, no empty f-stop), so our own save's echo matches
  const poseKey = (c) => { try { return c ? JSON.stringify(normStill(c)) : ''; } catch { return ''; } };
  function saveStill() { const p = viewport.freePose(); savedStill = poseKey(p); setImage({ camera: p }, true); }
  function keepStill() {
    clearTimeout(stillTimer);
    stillTimer = setTimeout(() => { if (isImage() && store.doc) saveStill(); }, 600);
  }
  const shotPoseNow = () => {
    const s = store.doc && sampleCamera(store.doc.timeline, store.state.time);
    return s ? { position: s.position, target: s.target, fov: s.fov, roll: s.roll || 0, fstop: s.fstop || null } : null;
  };
  function matchShot() { const p = shotPoseNow(); if (p) { viewport.glideTo(p); setTimeout(keepStill, IN); } }
  // the still camera moves by orbit, fly, lens wheel and click-to-aim: keep it once it settles
  // The still camera changed by someone else (the agent, an undo): go there. Our own saves come back equal.
  // Called on every doc and by the poll below, so a change that lands mid-switch or mid-glide is applied after.
  function reconcileStill() {
    if (!isImage() || !store.doc || morph || viewport.glide || viewport.frameTween) return;
    const cam = settings().camera, key = poseKey(cam);
    if (!key || key === savedStill) return;
    savedStill = key;
    if (key !== poseKey(viewport.freePose())) { clearTimeout(stillTimer); viewport.glideTo(cam, reduced() ? 0 : 240); reconciling = viewport.glide && { cam, key, glide: viewport.glide }; }
  }
  // a still camera set by someone else that hasn't been applied yet (it landed mid-switch or mid-glide)
  let reconciling = null; // the camera reconcileStill is gliding to: still pending until the glide ends
  function pendingStill() {
    // the doc's camera first: one that changed again mid-glide replaces the glide's target
    const cam = settings().camera, key = poseKey(cam);
    if (key && key !== savedStill) return { cam, key };
    if (reconciling && viewport.glide === reconciling.glide) return reconciling;
    reconciling = null;
    return null;
  }
  // apply it now, without a glide: Generate must capture that camera, not the pose it is gliding from
  function settleStill() {
    const p = pendingStill();
    if (!p) return;
    savedStill = p.key; clearTimeout(stillTimer); reconciling = null;
    viewport.glideTo(p.cam, 0);
  }
  let lastPose = '';
  setInterval(() => {
    if (!isImage() || !store.doc) return;
    reconcileStill();
    const p = JSON.stringify(viewport.freePose());
    if (p !== lastPose) { lastPose = p; keepStill(); thumbDirty = true; }
    syncCamera();
  }, 250);

  // the frame chip shows the frame as it will be sent, refreshed when the camera settles
  let thumbDirty = true, thumbAt = 0;
  function drawThumb() {
    if (!isImage() || !store.doc || viewport.glide || viewport.frameTween) return;
    const [a, b] = aspectOf(settings().aspect);
    const w = 96, hh = Math.round(96 * b / a);
    if (frameThumb.height !== hh) frameThumb.height = hh;
    const c = viewport.renderShot(store.state.time, w * 2, hh * 2, { view: 'free', grid: false, dof: false });
    frameThumb.getContext('2d').drawImage(c, 0, 0, w, hh);
    thumbDirty = false;
  }
  setInterval(() => { if (thumbDirty && performance.now() - thumbAt > 500) { thumbAt = performance.now(); try { drawThumb(); } catch {} } }, 300);

  // ---------- references ----------
  let refs = []; // { id, preview, file?, pending, error? }
  async function toPng(f) {
    const url = URL.createObjectURL(f);
    try {
      const img = await new Promise((ok, bad) => { const i = new Image(); i.onload = () => ok(i); i.onerror = bad; i.src = url; });
      const k = Math.min(1, 2048 / Math.max(img.naturalWidth, img.naturalHeight));
      const c = h('canvas', { width: Math.round(img.naturalWidth * k), height: Math.round(img.naturalHeight * k) });
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      return c.toDataURL(f.type === 'image/jpeg' ? 'image/jpeg' : 'image/png', 0.92);
    } finally { URL.revokeObjectURL(url); }
  }
  async function addRefs(files) {
    for (const f of [...files].filter((x) => /^image\/(png|jpeg|webp)$/.test(x.type)).slice(0, REF_MAX - refs.length)) {
      const r = { id: Math.random().toString(36).slice(2), preview: URL.createObjectURL(f), pending: true };
      refs.push(r); renderRefs();
      try {
        const res = await store.post('/api/image/file', { data: await toPng(f), name: f.name || 'reference' });
        if (!res.ok) throw new Error(res.error);
        r.file = res.file;
      } catch (e) { r.error = e.message || 'upload failed'; }
      r.pending = false; renderRefs();
    }
  }
  const addRefFile = (file) => { if (refs.length < REF_MAX && !refs.some((r) => r.file === file)) { refs.push({ id: file, preview: `/images/${file}`, file, pending: false }); renderRefs(); } };
  function renderRefs() {
    refsEl.replaceChildren(...refs.map((r) => h(`span.imgc-ref${r.pending ? '.is-pending' : ''}${r.error ? '.is-error' : ''}`, { title: r.error ? `Upload failed: ${r.error}` : 'Reference image' },
      h('img', { src: r.preview, alt: '' }), r.pending ? h('span.cc-spin') : null,
      h('button.imgc-ref-x', { type: 'button', 'aria-label': 'Remove reference', title: 'Remove', onClick: () => { refs = refs.filter((x) => x !== r); renderRefs(); } }, icon('close')))));
    addRefBtn.hidden = refs.length >= REF_MAX;
    refreshGenerate();
  }
  addRefBtn.addEventListener('click', () => refInput.click());
  refInput.addEventListener('change', () => { addRefs(refInput.files); refInput.value = ''; });
  composer.addEventListener('dragover', (e) => { if ([...(e.dataTransfer?.types || [])].includes('Files')) { e.preventDefault(); composer.classList.add('is-drop'); } });
  composer.addEventListener('dragleave', (e) => { if (!composer.contains(e.relatedTarget)) composer.classList.remove('is-drop'); });
  composer.addEventListener('drop', (e) => { e.preventDefault(); e.stopPropagation(); composer.classList.remove('is-drop'); if (e.dataTransfer?.files?.length) addRefs(e.dataTransfer.files); });
  input.addEventListener('paste', (e) => { const fs = [...(e.clipboardData?.files || [])].filter((f) => f.type.startsWith('image/')); if (fs.length) { e.preventDefault(); addRefs(fs); } });

  // ---------- prompt field ----------
  try { input.value = localStorage.getItem(PROMPT_KEY) || ''; } catch {}
  function autosize() {
    input.style.height = 'auto';
    input.style.height = `${Math.min(160, input.scrollHeight)}px`;
    try { localStorage.setItem(PROMPT_KEY, input.value); } catch {}
    refreshGenerate();
  }
  input.addEventListener('input', autosize);
  input.addEventListener('keydown', (e) => {
    e.stopPropagation(); // keep scene shortcuts out of typing
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); generate(); }
    if (e.key === 'Escape') input.blur();
  });
  let sending = false;
  function refreshGenerate() {
    const bad = refs.some((r) => r.error);
    const ready = !!input.value.trim() && !refs.some((r) => r.pending) && !bad && !sending;
    genBtn.disabled = !ready;
    genBtn.title = !input.value.trim() ? 'Describe the image first' : bad ? 'A reference failed to upload: remove it first' : `Generate ${settings().count} take${settings().count === 1 ? '' : 's'} from this frame (Enter). Each take costs credits`;
  }

  // ---------- Generate ----------
  async function generate({ prompt = input.value.trim(), camera, frame, refFiles, aspect, model, size, count } = {}) {
    if (!prompt || sending || (!refFiles && refs.some((r) => r.pending || r.error))) return;
    sending = true; refreshGenerate();
    const s = settings();
    aspect ||= s.aspect; model ||= s.model; size ||= s.size; count ||= s.count;
    refFiles ||= refs.filter((r) => r.file).map((r) => r.file);
    const ids = [];
    try {
      if (!frame) {
        await viewport.loaded();
        settleStill();
        const [a, b] = aspectOf(aspect);
        const w = a >= b ? FRAME_LONG : Math.round(FRAME_LONG * a / b), hh = a >= b ? Math.round(FRAME_LONG * b / a) : FRAME_LONG;
        const c = viewport.renderShot(store.state.time, w, hh, { view: 'free', grid: false });
        camera = viewport.freePose(); // the pose the frame was rendered from, before anything can move it
        const up = await store.post('/api/image/file', { data: c.toDataURL('image/png'), name: 'frame' });
        if (!up.ok) throw new Error(up.error || 'could not save the frame');
        frame = up.file;
      }
      for (let i = 0; i < count; i++) {
        const r = await store.post('/api/takes', { op: 'add', prompt, model, size, aspect, camera, frame, refs: refFiles, source: 'ui' });
        if (!r.ok) throw new Error(r.error);
        ids.push(r.result.id);
      }
      // the takes are removed only when the server says it did not queue the request. When the answer is lost
      // the server may still have queued it, or may queue it later: the takes are marked failed as "unsent",
      // which the server ignores for a take its request reached and undoes if the request arrives after
      let res;
      try { res = await store.post('/api/prompt', {
        text: IMAGE_REQUEST + prompt,
        context: { view: 'image', time: +store.state.time.toFixed(3), camera: { ...camera, view: 'image' } },
        image: { takes: ids, frame, refs: refFiles, prompt, model, size, aspect },
      }); } catch (e) {
        for (const id of ids) store.post('/api/takes', { op: 'update', id, error: 'The request may not have reached your agent', unsent: true, source: 'ui' }).catch(() => {});
        ids.length = 0;
        throw e;
      }
      if (!res.ok) throw new Error(res.error || 'could not send');
      if (!res.agent) toast('Queued. Your agent picks it up when it is listening.', { ms: 4000 });
      strip.scrollTo({ left: strip.scrollWidth, behavior: reduced() ? 'auto' : 'smooth' });
    } catch (e) {
      for (const id of ids) store.post('/api/takes', { op: 'remove', id, source: 'ui' }).catch(() => {});
      toast(`Could not generate: ${e.message}`, { kind: 'error' });
    } finally { sending = false; refreshGenerate(); }
  }

  // ---------- the takes strip ----------
  const visibleTakes = () => (filterSeg.value === 'kept' ? store.takes.filter((t) => t.kept) : store.takes);
  let tickTimer = 0;
  function renderTakes() {
    const all = store.takes, list = visibleTakes();
    const kept = all.filter((t) => t.kept).length;
    filterSeg.querySelector('[data-value="all"] .cc-seg__label').textContent = `All ${all.length || ''}`.trim();
    filterSeg.querySelector('[data-value="kept"] .cc-seg__label').textContent = `Kept ${kept || ''}`.trim();
    filterSeg.hidden = !all.length;
    stripEmpty.hidden = !!list.length;
    stripEmpty.textContent = filterSeg.value === 'kept' && all.length ? 'No kept takes yet. Open a take and press Keep.' : 'Write the image prompt in the chat and press Generate. Takes show here as they arrive, saved with the scene.';
    const atEnd = strip.scrollLeft + strip.clientWidth >= strip.scrollWidth - 8;
    strip.replaceChildren(...list.map((t) => {
      const [a, b] = aspectOf(t.aspect);
      const w = Math.round(Math.max(30, Math.min(104, 48 * a / b)));
      const cls = `${t.id === openId ? '.is-open' : ''}${t.status === 'pending' ? '.is-pending' : ''}${t.status === 'failed' ? '.is-failed' : ''}${t.status === 'done' && !t.seen ? '.is-new' : ''}`;
      const el = h(`button.imgd-take${cls}`, { type: 'button', role: 'listitem', style: { width: `${w}px` }, title: `Take ${takeNo(t)}: ${t.prompt}`, onClick: () => openTake(t.id === openId ? null : t.id) },
        t.status === 'done' ? h('img', { src: `/images/${t.file}`, alt: `Take ${takeNo(t)}`, loading: 'lazy', draggable: false })
          : t.frame ? h('img.imgd-ghost', { src: `/images/${t.frame}`, alt: '', draggable: false }) : null,
        t.status === 'pending' ? h('span.imgd-clock.cc-mono', { 'data-at': t.at }, clock(Date.now() - t.at)) : null,
        t.status === 'pending' ? h('span.imgd-bar') : null,
        t.status === 'failed' ? h('span.imgd-fail', {}, '!') : null,
        t.kept ? h('span.imgd-star', {}, icon('starFill')) : null);
      return el;
    }));
    if (atEnd) strip.scrollLeft = strip.scrollWidth;
    clearInterval(tickTimer);
    if (all.some((t) => t.status === 'pending')) tickTimer = setInterval(() => {
      for (const c of strip.querySelectorAll('.imgd-clock')) c.textContent = clock(Date.now() - +c.dataset.at);
      if (openId) placeCaption();
    }, 1000);
  }

  // ---------- a take in the frame ----------
  let openId = null;
  let view = 'wipe'; try { view = localStorage.getItem(WIPE_KEY) || 'wipe'; } catch {}
  let wipe = 0.5, peek = false;
  const tvImg = h('img.tv-take', { alt: '', draggable: false });
  const tvFrame = h('img.tv-frame', { alt: 'Blockout', draggable: false });
  const tvBefore = h('div.tv-before', {}, tvFrame);
  const tvLine = h('div.tv-line', {}, h('div.tv-grip', {}, icon('chevronLeft'), icon('chevronRight')));
  const tvLabA = h('span.tv-lab.tv-lab--a.cc-mono', {}, 'BLOCKOUT');
  const tvLabB = h('span.tv-lab.tv-lab--b.cc-mono');
  const tvWait = h('div.tv-wait', {}, h('span.cc-mono.tv-wait-t'), h('span.tv-wait-bar'));
  const tvFail = h('div.tv-fail');
  const tvBox = h('div.tv-box', {}, tvImg, tvBefore, tvLine, tvLabA, tvLabB, tvWait, tvFail);
  const tvSeg = segmented({ options: [{ value: 'take', label: 'Take' }, { value: 'wipe', label: 'Wipe', icon: 'wipe' }], value: view, onChange: (v) => { view = v; try { localStorage.setItem(WIPE_KEY, v); } catch {} paintTake(); } });
  const keepBtn = button({ icon: 'star', label: 'Keep', kind: 'ghost', title: 'Keep this take (shows under Kept)', onClick: () => toggleKeep() });
  keepBtn.classList.add('tv-keep');
  const dlBtn = h('a.cc-btn.cc-btn--ghost.tv-dl', { title: 'Download the image' }, icon('download'), h('span.cc-btn__label', {}, 'Download'));
  const moreBtn = button({ icon: 'more', kind: 'ghost', title: 'More: use this camera, use as a video reference, more like this', onClick: () => { fillTakeMenu(); toggleMenu(takeMenu, moreBtn); } });
  const closeBtn = button({ icon: 'close', kind: 'ghost', title: 'Back to the live camera (Esc)', onClick: () => openTake(null) });
  const tvLeft = h('div.cc-panel.tv-bar.tv-bar--l', {}, tvSeg);
  const tvRight = h('div.cc-panel.tv-bar.tv-bar--r', {}, keepBtn, dlBtn, moreBtn, h('span.cc-divider'), closeBtn);
  const tv = h('div.take-view', { hidden: true }, tvBox, tvLeft, tvRight);
  const capL = h('span.frame-cap.frame-cap--l.cc-mono');
  const capR = h('span.frame-cap.frame-cap--r.cc-mono');
  document.body.append(tv, capL, capR);

  const takeById = (id) => store.takes.find((t) => t.id === id);
  function openTake(id) {
    closeMenus();
    openId = id && takeById(id) ? id : null;
    peek = false;
    const t = openId && takeById(openId);
    if (t?.status === 'done' && !t.seen) store.post('/api/takes', { op: 'update', id: t.id, seen: true, source: 'ui' });
    tv.hidden = !openId;
    document.body.classList.toggle('take-open', !!openId);
    if (openId && !reduced()) tv.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 140, easing: EASE });
    paintTake(); renderTakes(); refreshSettings();
  }
  function paintTake() {
    const t = openId && takeById(openId);
    if (!t) { if (openId) openTake(null); return; }
    const done = t.status === 'done';
    tvImg.hidden = !done;
    if (done && tvImg.getAttribute('src') !== `/images/${t.file}`) tvImg.src = `/images/${t.file}`;
    if (t.frame && tvFrame.getAttribute('src') !== `/images/${t.frame}`) tvFrame.src = `/images/${t.frame}`;
    const w = !done ? 1 : peek ? 1 : view === 'wipe' ? wipe : 0;
    tvBefore.style.width = `${w * 100}%`;
    tvBefore.hidden = !t.frame;
    tvBefore.classList.toggle('is-dim', !done);
    tvLine.hidden = !done || peek || view !== 'wipe';
    tvLine.style.left = `${wipe * 100}%`;
    tvLabA.hidden = !done || (view !== 'wipe' && !peek);
    tvLabB.hidden = !done || peek || view !== 'wipe';
    tvLabB.textContent = `TAKE ${takeNo(t)}`;
    tvWait.hidden = t.status !== 'pending';
    tvFail.hidden = t.status !== 'failed';
    if (t.status === 'failed') tvFail.replaceChildren(h('b', {}, 'Couldn’t generate this take'), h('span', {}, t.error || 'The job failed.'),
      button({ icon: 'retry', label: 'Try again', title: 'Generate this take again, same frame and prompt', onClick: () => retry(t) }));
    tvSeg.value = view;
    tvLeft.hidden = !done;
    keepBtn.hidden = dlBtn.hidden = !done;
    keepBtn.setActive(!!t.kept);
    keepBtn.querySelector('.cc-btn__label').textContent = t.kept ? 'Kept' : 'Keep';
    keepBtn.firstChild.replaceWith(icon(t.kept ? 'starFill' : 'star'));
    if (done) { dlBtn.href = `/images/${t.file}`; dlBtn.download = `${store.doc?.meta.name || 'blockout'}-take-${takeNo(t)}${t.file.slice(t.file.lastIndexOf('.'))}`; }
    placeTake(); placeCaption();
  }
  function placeTake() {
    const f = viewport.shotFrame, t = openId && takeById(openId);
    if (!f || !t) { tv.hidden = true; return; }
    tv.hidden = false;
    Object.assign(tv.style, { left: `${f.x}px`, top: `${f.y}px`, width: `${f.w}px`, height: `${f.h}px` });
    // the take keeps its own aspect, fitted inside the frame
    const [a, b] = aspectOf(t.aspect);
    const k = Math.min(f.w / a, f.h / b), bw = a * k, bh = b * k;
    Object.assign(tvBox.style, { left: `${(f.w - bw) / 2}px`, top: `${(f.h - bh) / 2}px`, width: `${bw}px`, height: `${bh}px` });
    tvFrame.style.width = `${bw}px`; tvFrame.style.height = `${bh}px`;
  }
  function placeCaption() {
    const f = viewport.shotFrame;
    const show = isImage() && !!f && !viewport.frameTween;
    capL.hidden = capR.hidden = !show;
    if (!show) return;
    const t = openId && takeById(openId);
    const s = settings();
    if (t) {
      const list = visibleTakes(), i = list.indexOf(t);
      const px = t.width && t.height ? ` · ${t.width} × ${t.height}` : '';
      capL.textContent = `TAKE ${takeNo(t)}${i >= 0 ? ` OF ${list.length}` : ''} · ${(IMAGE_MODELS[t.model]?.label || t.model).toUpperCase()} · ${t.size}${px} · ${t.status === 'pending' ? `GENERATING ${clock(Date.now() - t.at)}` : t.status === 'failed' ? 'FAILED' : ago(t.doneAt || t.at).toUpperCase()}`;
      capR.textContent = 'ESC · BACK TO THE LIVE CAMERA';
      tvWait.firstChild.textContent = `Generating · ${clock(Date.now() - t.at)}`;
    } else {
      capL.textContent = `IMAGE · ${s.aspect} · ${s.size} · LIVE`;
      capR.textContent = '';
    }
    capL.style.left = `${f.x}px`; capL.style.top = `${f.y - 20}px`;
    capR.style.right = `${innerWidth - f.x - f.w}px`; capR.style.top = `${f.y - 20}px`;
  }
  // drag anywhere on the take to move the wipe
  tvBox.addEventListener('pointerdown', (e) => {
    const t = takeById(openId);
    if (t?.status !== 'done' || e.button !== 0) return;
    if (view !== 'wipe') { view = 'wipe'; tvSeg.value = view; }
    e.preventDefault();
    tvBox.setPointerCapture(e.pointerId);
    const move = (ev) => { const r = tvBox.getBoundingClientRect(); wipe = Math.max(0, Math.min(1, (ev.clientX - r.left) / r.width)); paintTake(); };
    move(e);
    const up = () => { tvBox.removeEventListener('pointermove', move); tvBox.removeEventListener('pointerup', up); };
    tvBox.addEventListener('pointermove', move);
    tvBox.addEventListener('pointerup', up);
  });
  const toggleKeep = () => { const t = takeById(openId); if (t) store.post('/api/takes', { op: 'update', id: t.id, kept: !t.kept, source: 'ui' }); };
  let delArmed = 0;
  function fillTakeMenu() {
    const t = takeById(openId);
    if (!t) return;
    const lens = t.camera ? `${Math.round(fovToLens(t.camera.fov))} mm${t.camera.fstop ? ` · f/${t.camera.fstop}` : ''}` : '';
    const item = (ic, label, fn, extra) => h('button.imgm-item', { type: 'button', role: 'menuitem', onClick: fn }, icon(ic), h('span', {}, label), extra ? h('span.imgm-about.imgm-right', {}, extra) : null);
    delArmed = 0;
    const del = item('trash', 'Delete take', (e) => {
      if (!delArmed) { e.stopPropagation(); delArmed = 1; del.querySelector('span').textContent = 'Click again to delete'; return; }
      store.post('/api/takes', { op: 'remove', id: t.id, source: 'ui' }); openTake(null);
    });
    del.classList.add('is-danger');
    takeMenu.replaceChildren(
      ...(t.camera ? [item('camera', 'Use this camera', () => useCamera(t), lens)] : []),
      item('film', 'Use as a video reference', () => useForVideo(t)),
      item('retry', 'More like this', () => moreLike(t)),
      h('div.imgm-sep'),
      item('copy', 'Copy prompt', () => navigator.clipboard?.writeText(t.prompt).then(() => toast('Prompt copied', { ms: 1400 }), () => {})),
      del);
  }
  function useCamera(t) {
    openTake(null);
    if (t.aspect !== settings().aspect) setImage({ aspect: t.aspect });
    viewport.glideTo(t.camera);
    setTimeout(keepStill, IN);
  }
  async function useForVideo(t) {
    const dir = (await store.post('/api/takes', { op: 'update', id: t.id, kept: true, source: 'ui' })).dir || '';
    setMode('video');
    store.emit('compose', { text: `${RENDER_REQUEST}Use the image mode take ${t.id} (${dir}/${t.file}) as a reference image. `, hint: 'Send to start. Nothing costs credits until you confirm.' });
  }
  function moreLike(t) {
    openTake(null);
    input.value = t.prompt; autosize();
    if (t.file) addRefFile(t.file);
    chat?.showImage();
  }
  const retry = (t) => generate({ prompt: t.prompt, camera: t.camera, frame: t.frame, refFiles: t.refs || [], aspect: t.aspect, model: t.model, size: t.size, count: 1 });
  function stepTake(d) {
    const list = visibleTakes();
    if (!list.length) return;
    const i = list.findIndex((t) => t.id === openId);
    const next = i < 0 ? (d < 0 ? list.length - 1 : 0) : Math.max(0, Math.min(list.length - 1, i + d));
    openTake(list[next].id);
    strip.querySelector('.is-open')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  // ---------- keys in image mode ----------
  const VIDEO_ONLY = new Set(['k', 'c', 'home', 'end', 'arrowleft', 'arrowright']);
  addEventListener('keydown', (e) => {
    if (!isImage() || e.target.closest?.('input, select, textarea, [contenteditable]') || e.metaKey || e.ctrlKey) return;
    const k = e.key.toLowerCase();
    const stop = () => { e.preventDefault(); e.stopImmediatePropagation(); };
    if (k === 'escape') {
      if (menuAnchor) { stop(); return closeMenus(); }
      if (openId) { stop(); return openTake(null); }
      return;
    }
    if (k === '[' || k === ']') { stop(); return e.shiftKey ? null : stepTake(k === '[' ? -1 : 1); }
    if (k === ' ') { stop(); if (openId && !e.repeat) { peek = true; paintTake(); } return; }
    if (k === 'n' && e.shiftKey) return stop();
    if (VIDEO_ONLY.has(k)) return stop();
  }, true);
  addEventListener('keyup', (e) => { if (e.key === ' ' && peek) { peek = false; paintTake(); } }, true);

  // ---------- switching modes ----------
  const tlEl = () => document.getElementById('timeline');
  // the fields both modes share, in the timeline bar: they glide into the dock and back
  const tlShared = () => {
    const bar = tlEl()?.querySelector('.tl-bar');
    if (!bar) return [];
    const plain = [...bar.querySelectorAll(':scope > .cc-affix:not(.tl-fstop)')];
    return [bar.querySelector(':scope > .mode-seg'), plain[0], bar.querySelector(':scope > .tl-fstop'), plain[1]];
  };
  const dockShared = () => [dockSeg, lensField, fstopField, rollField];
  let videoPose = null, videoView = 'free';
  try { const v = JSON.parse(sessionStorage.getItem(VIDEO_KEY) || 'null'); if (v) ({ pose: videoPose, view: videoView } = v); } catch {}
  let morph = null;

  function enterCamera(animate, restoring = false) {
    const s = store.state;
    const fromShot = !restoring && s.view === 'shot';
    const shotNow = fromShot ? viewport.getPose() : null;
    // a reload in image mode keeps the video camera saved before it (the free camera now holds the still)
    if (!restoring || !videoPose) {
      videoView = s.view;
      videoPose = viewport.freePose();
      try { sessionStorage.setItem(VIDEO_KEY, JSON.stringify({ pose: videoPose, view: videoView })); } catch {}
    }
    beside?.hide?.(); compare?.hide?.();
    store.set({ playing: false, key: null, view: 'free' });
    const still = settings().camera || shotPoseNow() || videoPose;
    if (shotNow) viewport.glideTo(shotNow, 0); // pick up exactly where the shot camera is, so nothing jumps
    viewport.glideTo(still, animate ? IN : 0);
  }
  function exitCamera(animate) {
    clearTimeout(stillTimer);
    // a still camera someone else set and we haven't applied yet stays as they set it
    const pend = pendingStill();
    if (pend) savedStill = pend.key;
    else if (store.doc) saveStill();
    if (videoView === 'shot') {
      // the shot camera takes over: cross-fade from the still so the cut is soft
      if (animate) crossfade();
      if (videoPose) viewport.glideTo(videoPose, 0);
      store.set({ view: 'shot' });
    } else if (videoPose) viewport.glideTo(videoPose, animate ? OUT : 0);
  }
  function crossfade() {
    try {
      const url = viewport.capture();
      if (!url) return;
      const img = h('img.mode-xfade', { src: url, alt: '' });
      document.getElementById('stage').append(img);
      img.animate([{ opacity: 1 }, { opacity: 0 }], { duration: OUT, easing: EASE }).finished.then(() => img.remove(), () => img.remove());
    } catch {}
  }

  /** Switch between video and image mode, with the fold (see the design canvas's motion spec). */
  function setMode(next, { animate = !reduced(), restoring = false } = {}) {
    if (next !== 'image' && next !== 'video') return;
    barSeg.value = dockSeg.value = store.state.mode;
    if (next === store.state.mode || !store.doc) return;
    morph?.finish();
    closeMenus();
    if (next === 'video' && openId) openTake(null);
    const tl = tlEl();
    const toImage = next === 'image';
    // where things are before the switch
    const fromPanel = (toImage ? tl : dock).getBoundingClientRect();
    const fromShared = (toImage ? tlShared() : dockShared()).map((el) => el?.getBoundingClientRect());
    viewport.animateFrame(animate ? (toImage ? IN : OUT) : 0);
    if (!animate) viewport.frameTween = null;
    if (toImage) enterCamera(animate, restoring); else exitCamera(animate);
    // the new layout
    dock.hidden = false; tl.hidden = false;
    document.body.classList.toggle('mode-image', toImage);
    store.set({ mode: next });
    barSeg.value = dockSeg.value = next;
    refreshSettings(); renderTakes(); syncCamera();
    if (!animate) { dock.hidden = !toImage; tl.hidden = toImage; return reducedSwap(toImage); }
    const into = toImage ? dock : tl, outOf = toImage ? tl : dock;
    const toPanel = into.getBoundingClientRect();
    const toShared = (toImage ? dockShared() : tlShared());
    const dur = toImage ? IN : OUT;
    // one panel folds from the old shape to the new; the old content fades out under it, the new fades in
    const ghost = h('div.cc-panel.mode-ghost');
    document.body.append(ghost);
    document.body.classList.add('is-morphing');
    into.classList.add('is-arriving'); outOf.classList.add('is-leaving');
    const anims = [];
    const R = (r) => ({ left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px` });
    anims.push(ghost.animate([R(fromPanel), R(toPanel)], { duration: dur - 30, delay: 30, easing: EASE, fill: 'both' }));
    const outKids = [...outOf.children].flatMap((c) => (c.classList.contains('tl-bar') || c.classList.contains('imgd-cam') ? [...c.children] : [c]));
    const shared = new Set(toImage ? tlShared() : dockShared());
    for (const c of outKids) if (!shared.has(c)) anims.push(c.animate([{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'translateY(3px)' }], { duration: 140, easing: 'ease-out', fill: 'both' }));
    for (const c of outKids) if (shared.has(c)) c.style.visibility = 'hidden';
    const inKids = [...into.children].flatMap((c) => (c.classList.contains('tl-bar') || c.classList.contains('imgd-cam') ? [...c.children] : [c]));
    const inShared = new Set(toShared);
    let i = 0;
    for (const c of inKids) {
      if (inShared.has(c)) continue;
      anims.push(c.animate([{ opacity: 0, transform: 'translateY(4px)' }, { opacity: 1, transform: 'none' }], { duration: dur - 220 + 60, delay: Math.min(dur - 120, (toImage ? 220 : 160) + 30 * Math.min(i++, 4)), easing: EASE, fill: 'both' }));
    }
    // the shared fields glide from where they were to where they live now
    toShared.forEach((el, j) => {
      const a = fromShared[j], b = el?.getBoundingClientRect();
      if (!a || !b || !el) return;
      anims.push(el.animate([{ transform: `translate(${a.left - b.left}px, ${a.top - b.top}px)` }, { transform: 'none' }], { duration: dur - 30, delay: 30, easing: EASE, fill: 'both' }));
    });
    let done = false;
    const finish = () => {
      if (done) return; done = true;
      for (const a of anims) a.cancel();
      ghost.remove();
      for (const c of outKids) c.style.visibility = '';
      document.body.classList.remove('is-morphing');
      into.classList.remove('is-arriving'); outOf.classList.remove('is-leaving');
      outOf.hidden = true; into.hidden = false;
      morph = null;
      viewport.layout();
      refreshSettings();
    };
    morph = { finish };
    setTimeout(finish, dur + 40);
  }
  function reducedSwap(toImage) {
    if (reduced()) (toImage ? dock : tlEl()).animate([{ opacity: 0 }, { opacity: 1 }], { duration: 120 });
    viewport.layout(); refreshSettings();
  }

  // ---------- wiring ----------
  viewport.capture ||= () => { viewport.tick(); return viewport.renderer.domElement.toDataURL('image/jpeg', 0.85); };
  store.on('state', (c) => {
    if (c.lens) syncCamera();
    if (c.time && isImage()) { refreshSettings(); thumbDirty = true; }
    if (c.mode) { barSeg.value = dockSeg.value = store.state.mode; }
  });
  store.on('doc', () => {
    refreshSettings();
    thumbDirty = true; // the scene or the aspect may have changed what the frame shows
    if (!isImage()) return;
    viewport.layout();
    reconcileStill();
  });
  store.on('takes', () => { renderTakes(); if (openId) paintTake(); });
  let first = true;
  store.on('doc', () => {
    if (!first) return;
    first = false;
    // a reload in image mode: come straight back into it
    if (isImage()) {
      store.state.mode = 'video';
      setMode('image', { animate: false, restoring: true });
    }
  });
  const onLayout = () => { if (openId) placeTake(); placeCaption(); };
  autosize(); renderRefs(); renderTakes();

  return { barSeg, setMode, onLayout, toggle: () => setMode(isImage() ? 'video' : 'image'), dock, openTake };
}
