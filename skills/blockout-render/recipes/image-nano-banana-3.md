# image-nano-banana-3

Still images for Blockout's image mode (references/image.md) with Gemini Nano Banana 3 (released 2026-12-08), the
ComfyUI partner node `GeminiNanoBanana3` ("Gemini Nano Banana 3", ComfyUI 0.47.5 and later). It bills Comfy
credits per image (about $0.05 at 1K, $0.07 at 2K, $0.16 at 4K, plus a little for thinking).

- **Graph**: `LoadImage (the frame) → GeminiNanoBanana3 images.image_1 → SaveImage`. One run makes one image:
  run the graph once per take.
- **images**: an autogrow input, one slot per image: `images.image_1` … `images.image_14`. The layout frame stays
  `image_1`; `fill --image` adds `images.image_2` and on for references, each wired straight into the node (no
  ImageBatch, no cropping). `--image none` takes the frame out for a prompt-only take.
- **resolution**: 1K, 2K, 4K (the take's size; the node also has 8K and custom, unused here).
- **resolution.aspect_ratio**: auto, 1:1, 2:3, 3:2, 3:4, 4:3, 4:5, 5:4, 9:16, 16:9, 21:9 and more. Set it to the
  take's aspect (`--ratio`); never leave it on auto, or the output may follow the frame's shape.
- **background**: `opaque` (the node also offers `transparent` for a cut-out with alpha, and `auto`).
- **thinking_level**: MINIMAL, MEDIUM (default), HIGH. HIGH costs a little more and helps a busy layout.
- **seed**: the node ignores it (Google's API has no seed); `--seed new` still makes each take a fresh run.
- **response_modalities**: IMAGE.
- Check the node's inputs on the user's ComfyUI first (`get_node` / `comfy nodes show GeminiNanoBanana3`). If the
  node is missing (ComfyUI older than 0.47.5), say so and offer Nano Banana Pro; do not fall back silently.
