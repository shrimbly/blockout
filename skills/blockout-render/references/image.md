# Image mode: stills from the blockout

In Blockout's image mode the user frames a still (the free camera, seen through a frame at the image's
aspect) and presses **Capture**, which puts the frame in the image prompt in the chat as the layout. They can
add earlier takes or uploads too, write a prompt and press **Generate**. The app opens one **take**
per image asked for (they tick in the chat, right under the request, while they wait) and sends you one canvas prompt:

```
[canvas prompt p…] Generate images with ComfyUI (blockout-render skill, image mode). <their prompt>
images: <scene folder>/images/capture-….png [, references …]
image request from image mode: 2 takes (take-7, take-8), model nano-banana-pro, 2K, aspect 16:9. …
```

The first image, when there is one, sets the **layout** (where things are, the lens, the horizon): usually a
capture of the blockout. Any others are references (a face, a place, a look). With no images, the request
says so. Generate from the prompt alone: fill with `--image none`, which takes the recipe's image node out (otherwise
its `REPLACE-…` placeholder stays wired to the model). Settings are the image mode's own:
`canvas image` prints them, `canvas takes` lists every take.

## Rules for this flow

- **Pressing Generate was the go.** Do not show a confirm card or a prompt review: the user wrote the
  prompt and chose the model, size and count in the image prompt. Run it.
- **Every take ends.** Each take id in the request gets `canvas take <id> --file <image>` or
  `canvas take <id> --fail "<why, in plain words>"`. The Stop hook holds the session while a take is still
  generating. Do not post a progress card; the takes under the request in the chat are the progress.
- One line in the chat at the end: `canvas say --reply <prompt id> "2 takes from Nano Banana Pro, 41 s."`
  Do not attach the images to your reply; they already show under the request in the chat.
- Ask nothing unless something is missing that you cannot work out (no ComfyUI connected: say what to set
  up, references/running.md, and fail the takes with that reason).

## Steps

1. **Recipe by model.** `nano-banana-3`: the built-in `image-nano-banana-3` recipe (node `GeminiNanoBanana3`,
   ComfyUI 0.47.5+; read its notes: images are numbered slots, the ratio is `resolution.aspect_ratio`).
   `nano-banana-pro` and `nano-banana-2`: the built-in `image-nano-banana-pro` recipe
   (nano-banana-2 sets the node's `model` to `Nano Banana 2 (Gemini 3.1 Flash Image)`: `--set 2.model=…`).
   `seedream-5.5`: no built-in recipe yet. Build the same graph with `ByteDanceSeedreamNodeV3` (model
   `seedream 5.5`; layout image into `images`). Pick its size preset for the take's size and aspect (1K, 2K or 4K at
   that ratio), or `Custom` width and height within 0.92 to 8.29 megapixels. Check its inputs with `get_node` /
   `comfy nodes show` first, and save the graph as a recipe in `<scene folder>/recipes/` once it works.
   A recipe the user saved for images (in `<scene folder>/recipes/`) wins when they name it.
2. **Folder.** One folder for the request:
   `node <skill>/scripts/recipe.mjs folder --root <scene folder> --scene <scene name> --shot still`
   Copy the layout image in as `frame.png` (when there is one) and the references under `refs/`.
3. **Prompt.** Write `prompt.txt` from the user's prompt. Keep their words and add what the model needs
   to hold the layout, in this shape:
   - **Layout image is a capture** (a `capture-….png`, the grey-box blockout): "Turn this blockout render into a
     finished photograph. Keep the composition, camera angle, lens and the position and size of every object
     exactly as in the first image. Grey boxes are placeholders: <what each one is, from the scene: `canvas ls`>.
     <their prompt>. <one line per reference: 'The woman looks like the second image.'>"
     Use the object names from `canvas ls` to say what the placeholders are (`house` → a house, `van` → a
     van), never invent things the scene does not have unless the prompt asks for them.
   - **Layout image is a finished take or an upload**: "Keep the composition, camera angle and framing of the
     first image. <their prompt>. <reference lines>" No placeholder lines and no scene objects: that image is
     not the blockout, so `canvas ls` does not describe it.
   - **No images**: their prompt, plus the aspect in words if it helps.
4. **Fill once per take**, each with a new seed:
   ```bash
   node <skill>/scripts/recipe.mjs fill <recipe.json> --out <folder>/take-7.json --image <uploaded layout image, or none> \
     --prompt-file <folder>/prompt.txt --ratio 16:9 --resolution 2K --seed new --prefix blockout/<scene>/take-7
   ```
   `--ratio` and `--resolution` are for the Nano Banana node only. A Seedream graph has no ratio or resolution
   slot (fill would stop on them): leave both out, its size is already in the graph (step 1).
   References: add them to the filled copy as the recipe notes say (LoadImage + ImageBatch chain).
5. **Run** every take's workflow (references/running.md: upload, submit, wait, download), all submitted at
   once so they run side by side. Poll every 15 to 30 seconds.
6. **Fill the takes** as each one lands: `canvas take <id> --file <downloaded image> --seed <seed>
   --width <w> --height <h>`. The app copies the image into `<scene folder>/images/` and shows it at once.
   A failed job: `canvas take <id> --fail "Comfy said the prompt was blocked"`.
7. Save `<folder>/takes.json` with `{ prompt id, takes: [{ id, seed, job, file }], recipe, where, seconds }`,
   then reply with one line.

## Follow-ups that come as plain prompts

- "More like this" in the app puts a take back in the prompt: same flow, with that take as an image.
- "Use as a video reference" starts a normal render request (SKILL.md flow) with the take's path in it:
  use that image as one of the render's reference images.
- "Try again" on a failed take sends a new request for one take with the same images, prompt and settings.
