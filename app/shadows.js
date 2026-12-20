// A directional shadow map measures distance across the light, not across the screen.
// Keep its grid fixed as the camera moves. For close-ups looking down at the ground,
// the eye and the four floor intersections also bound every visible receiver.
import * as THREE from 'three';

function floorView(camera, toLight) {
  if (camera.position.y <= 0) return null;
  camera.updateMatrixWorld();
  const eye = camera.position;
  const view = new THREE.Box3().expandByPoint(eye.clone().applyMatrix4(toLight));
  const ray = new THREE.Vector3();
  for (const x of [-1, 1]) for (const y of [-1, 1]) {
    ray.set(x, y, 0);
    // The live shot camera extends past the frame. Use the same corners as the export.
    const v = camera.view;
    if (v?.enabled) {
      ray.x = ((x + 1) * v.fullWidth - 2 * v.offsetX) / v.width - 1;
      ray.y = 1 - ((1 - y) * v.fullHeight - 2 * v.offsetY) / v.height;
    }
    ray.unproject(camera).sub(eye);
    if (ray.y >= 0) return null; // the view includes the horizon
    ray.multiplyScalar(-eye.y / ray.y).add(eye);
    view.expandByPoint(ray.applyMatrix4(toLight));
  }
  return view;
}

// A skinned vertex is a weighted average of its bone transforms. Bound each bone's
// vertices once, then transform just those boxes when a character moves.
const skinBoxes = new WeakMap();
function boneBoxes(geometry) {
  if (skinBoxes.has(geometry)) return skinBoxes.get(geometry);
  const { position, skinIndex, skinWeight } = geometry.attributes;
  const boxes = [], p = new THREE.Vector3();
  for (let i = 0; i < position.count; i++) {
    p.fromBufferAttribute(position, i);
    for (let j = 0; j < 4; j++) {
      if (!skinWeight.getComponent(i, j)) continue;
      const bone = skinIndex.getComponent(i, j);
      (boxes[bone] ??= new THREE.Box3()).expandByPoint(p);
    }
  }
  skinBoxes.set(geometry, boxes);
  return boxes;
}

export function fitSunShadow(sun, direction, objects, ground, camera, extra = []) {
  const { shadow } = sun, sc = shadow.camera;
  const axis = new THREE.Vector3().fromArray(direction).normalize();
  if (!axis.lengthSq()) axis.set(0, 1, 0);
  sc.up.set(0, 1, 0);
  if (Math.abs(axis.y) > 0.9999) sc.up.set(0, 0, 1);
  const toLight = new THREE.Matrix4().lookAt(axis, new THREE.Vector3(), sc.up).transpose();
  const casters = new THREE.Box3(), box = new THREE.Box3();
  const localToLight = new THREE.Matrix4();
  let top = 0;
  function addBox(local, world) {
    top = Math.max(top, box.copy(local).applyMatrix4(world).max.y);
    casters.union(box.copy(local).applyMatrix4(localToLight.multiplyMatrices(toLight, world)));
  }
  function include(mesh) {
    if (!mesh.isMesh || !mesh.castShadow || !mesh.geometry.attributes.position) return;
    if (mesh.isSkinnedMesh && !mesh.geometry.morphAttributes.position) {
      const { bones, boneInverses } = mesh.skeleton;
      const world = new THREE.Matrix4().multiplyMatrices(mesh.matrixWorld, mesh.bindMatrixInverse);
      const pose = new THREE.Matrix4();
      boneBoxes(mesh.geometry).forEach((bounds, i) => {
        pose.multiplyMatrices(world, bones[i].matrixWorld).multiply(boneInverses[i]).multiply(mesh.bindMatrix);
        addBox(bounds, pose);
      });
      return;
    }
    // Skins with morph targets and instanced meshes have their own bounds.
    const source = mesh.boundingBox !== undefined ? mesh : mesh.geometry;
    if (!source.boundingBox) source.computeBoundingBox();
    addBox(source.boundingBox, mesh.matrixWorld);
  }
  for (const root of [objects, ...extra]) {
    root.updateMatrixWorld();
    root.traverseVisible(include);
  }

  // Move the light and its target together along the sun axis. Never crop depth to
  // the shot: objects outside the frame can still cast shadows into it.
  const front = casters.isEmpty() ? 0 : casters.max.z;
  sun.target.position.copy(axis).multiplyScalar(front);
  sun.position.copy(sun.target.position).add(axis);
  if (casters.isEmpty()) return;
  let back = casters.min.z;
  if (ground.visible && axis.y > 0) {
    const { width, height } = ground.geometry.parameters;
    const floorBack = -(width * Math.abs(axis.x) + height * Math.abs(axis.z)) / 2;
    back = Math.min(back, Math.max(back - top / axis.y, floorBack));
  }
  sc.near = 0.1;
  sc.far = front - back + 2;

  const view = ground.visible && floorView(camera, toLight);
  const span = (b) => Math.max(b.max.x - b.min.x, b.max.y - b.min.y);
  const area = view && span(view) < span(casters) ? view : casters;
  // Leave room for filtering, step the scale in half octaves and snap to whole texels.
  const size = 2 ** (Math.ceil(2 * Math.log2(Math.max(0.001, span(area) * 1.05))) / 2);
  const texel = size / shadow.mapSize.x;
  const center = area.getCenter(new THREE.Vector3()).divideScalar(texel).round().multiplyScalar(texel);
  sc.left = center.x - size / 2; sc.right = center.x + size / 2;
  sc.bottom = center.y - size / 2; sc.top = center.y + size / 2;
  sc.updateProjectionMatrix();
  shadow.normalBias = 0.3 * texel;
  shadow.bias = -0.1 * texel / (sc.far - sc.near);
}
