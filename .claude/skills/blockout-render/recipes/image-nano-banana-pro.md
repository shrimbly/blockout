# image-nano-banana-pro

Still images for Blockout's image mode (references/image.md): the blockout frame in, one image out.
Nano Banana Pro is Google's Gemini 3 Pro Image, the ComfyUI partner node `GeminiImage2Node`
("Nano Banana Pro (Google Gemini Image)"). It bills Comfy credits per image, on the cloud or locally.

- **Graph**: `LoadImage (the frame) → GeminiImage2Node.images → SaveImage`. One run makes one image: run
  the graph once per take, with its own seed.
- **model**: `gemini-3-pro-image-preview` (Nano Banana Pro, the default: holds the layout closely) or
  `Nano Banana 2 (Gemini 3.1 Flash Image)` (Nano Banana 2: faster, costs less). Same node, same inputs.
- **aspect_ratio**: auto, 1:1, 2:3, 3:2, 3:4, 4:3, 4:5, 5:4, 9:16, 16:9, 21:9. Set it to the take's aspect;
  never leave it on auto, or the model may crop the frame's layout.
- **resolution**: 1K, 2K, 4K (the take's size).
- **response_modalities**: IMAGE (no text back).
- **References**: `images` takes one IMAGE input that can hold up to 14 images as a batch. The frame stays
  first. To add the user's references, add a `LoadImage` per reference and chain `ImageBatch` nodes
  (`image1` = the frame or the batch so far, `image2` = the next reference) into `images`. ImageBatch
  scales each reference to the frame's size (centre crop), which is fine for a face or a look. Edit the
  filled copy in the take folder, never this file.
- **Seed**: INT. A new one per take (`--seed new`); the take's seed goes back with `canvas take --seed`.
- **Time**: usually 20 to 60 s per image on Comfy Cloud.
