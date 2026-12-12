// Depth of field for a camera with an f-stop: the scene is drawn into a target with its depth, then a
// full-screen pass blurs each pixel by its circle of confusion, worked out like a real lens: focal length
// (from the fov, full-frame equivalent), f-number, and the focus distance (the camera's aim point).
// One instance per renderer, since a render target belongs to the renderer that draws into it.

import * as THREE from 'three';
import { fovToLens } from '/core/curves.js';

const SENSOR = 24; // mm, full-frame height: the same sensor fovToLens assumes

const VERT = /* glsl */`
varying vec2 vUv;
void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`;

// Gather bokeh after Dennis Gustafsson's "bokeh depth of field in a single pass": samples on a golden-angle
// spiral, each counted when its own blur reaches this pixel, and a sharp thing behind can't bleed forward.
const FRAG = /* glsl */`
#include <common>
uniform sampler2D tColor;
uniform sampler2D tDepth;
uniform vec2 texel;      // 1 / target size
uniform float logFar;    // log2(far + 1): undoes the logarithmic depth buffer
uniform float focus;     // m
uniform float cocK;      // pixels of blur per unit of |z - focus| / z
uniform float maxR;      // pixels
uniform float ring;      // pixels: about the gap between samples, how soft a sample's edge is
varying vec2 vUv;

float dist(vec2 uv) { return exp2(texture2D(tDepth, uv).x * logFar) - 1.0; }
float coc(float z) { return min(maxR, cocK * abs(z - focus) / max(z, 1e-3)); }

void main() {
  float z0 = dist(vUv);
  float c0 = coc(z0);
  vec3 col = texture2D(tColor, vUv).rgb;
  float tot = 1.0;
  if (maxR > 0.5) {
    for (int i = 0; i < SAMPLES; i++) {
      float f = (float(i) + 0.5) / float(SAMPLES);
      float r = maxR * sqrt(f);
      float a = float(i) * 2.39996323;
      vec2 uv = vUv + vec2(cos(a), sin(a)) * r * texel;
      vec3 sc = texture2D(tColor, uv).rgb;
      float z = dist(uv);
      float c = coc(z);
      if (z > z0) c = min(c, c0 * 2.0); // a background sample only spreads as far as this pixel's own blur
      float m = smoothstep(r - ring, r + ring, c);
      col += mix(col / tot, sc, m);
      tot += 1.0;
    }
  }
  gl_FragColor = vec4(col / tot, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  // write the scene's depth too, so overlays drawn after this (gizmo, helpers) still hide behind things
  gl_FragDepth = texture2D(tDepth, vUv).x;
}`;

export class Dof {
  constructor(samples = 96) {
    this.target = null;
    this.material = new THREE.ShaderMaterial({
      vertexShader: VERT, fragmentShader: FRAG,
      defines: { SAMPLES: samples },
      uniforms: { tColor: { value: null }, tDepth: { value: null }, texel: { value: new THREE.Vector2() }, logFar: { value: 1 }, focus: { value: 1 }, cocK: { value: 0 }, maxR: { value: 0 }, ring: { value: 1 } },
      depthTest: true, depthWrite: true, depthFunc: THREE.AlwaysDepth,
    });
    this.samples = samples;
    this.quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.material);
    this.quad.frustumCulled = false;
    this.quadScene = new THREE.Scene();
    this.quadScene.add(this.quad);
    this.quadCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  }

  _ensure(renderer) {
    const size = renderer.getDrawingBufferSize(new THREE.Vector2());
    if (this.target && this.target.width === size.x && this.target.height === size.y) return size;
    this.target?.dispose();
    const depthTexture = new THREE.DepthTexture(size.x, size.y, THREE.FloatType);
    this.target = new THREE.WebGLRenderTarget(size.x, size.y, { type: THREE.HalfFloatType, samples: 4, depthTexture, colorSpace: THREE.LinearSRGBColorSpace });
    return size;
  }

  /**
   * Draw scene through camera with depth of field: fstop (f-number), focus (m from the camera).
   * overlay: objects to draw sharp on top afterwards (helpers, gizmo), depth-tested against the scene.
   */
  render(renderer, scene, camera, { fstop, focus, overlay = [] }) {
    const size = this._ensure(renderer);
    // pixels per mm of sensor: the frame (not the overscan around it) is the sensor's height
    const frameH = size.y * (camera.view?.enabled ? camera.view.fullHeight / camera.view.height : 1);
    const f = fovToLens(camera.fov); // mm
    const S = Math.max(focus * 1000, f * 1.01); // mm, beyond the focal length
    // CoC on the sensor (mm) = f² / (N (S - f)) · |z - S| / z, the same with z and S in metres
    const u = this.material.uniforms;
    u.cocK.value = ((f * f) / (fstop * (S - f))) * (frameH / SENSOR);
    u.maxR.value = Math.min(u.cocK.value, frameH * 0.03);
    u.ring.value = Math.max(0.5, u.maxR.value * Math.sqrt(Math.PI / this.samples) * 0.6);
    u.focus.value = S / 1000;
    u.logFar.value = Math.log2(camera.far + 1);
    u.texel.value.set(1 / size.x, 1 / size.y);
    u.tColor.value = this.target.texture;
    u.tDepth.value = this.target.depthTexture;

    const hidden = overlay.filter((o) => o.visible);
    for (const o of hidden) o.visible = false;
    const prev = renderer.getRenderTarget();
    renderer.setRenderTarget(this.target);
    renderer.render(scene, camera);
    renderer.setRenderTarget(prev);
    for (const o of hidden) o.visible = true;
    renderer.render(this.quadScene, this.quadCam);
    if (hidden.length) {
      // only the overlays this time, over what's there
      const bg = scene.background, auto = renderer.autoClear, vis = scene.children.map((c) => c.visible);
      scene.background = null; renderer.autoClear = false;
      scene.children.forEach((c) => { c.visible = hidden.includes(c); });
      renderer.render(scene, camera);
      scene.children.forEach((c, i) => { c.visible = vis[i]; });
      scene.background = bg; renderer.autoClear = auto;
    }
  }

  dispose() { this.target?.dispose(); this.material.dispose(); this.quad.geometry.dispose(); }
}
