# happywan-reference

HappyWan (Wan 4.0, Alibaba) reference-to-video (`HappyWanReferenceToVideoApi`, "HappyWan Reference to Video"),
released on ComfyUI on 2026-12-07. Built from Comfy's `api_happywan_r2v` template with the same blockout chain
as the Seedance recipe. A paid partner node: it spends Comfy credits on cloud and on a local ComfyUI alike, and
needs ComfyUI 0.47.4 or later. On 2026-12-07 the node was only on ComfyUI's master branch (0.47.4 not
released yet) and Comfy Cloud, which follows stable releases, did not have it or its templates. If `get_node
HappyWanReferenceToVideoApi` / `comfy nodes show` does not find it, say so and offer Seedance instead.

- **Models** (`happywan.model`, set with `fill --model`): `happywan` (the default, for finished renders) and
  `happywan-prime` (faster, costs more per second). Both take the same inputs.
- **References**: `@Video1` is the blockout, trimmed and muted inside the graph (`LoadVideo → Video Slice →
  GetVideoComponents → CreateVideo` with no audio). `@Image1`, `@Image2` are the look references (up to 50;
  `fill` adds `image3` and up). `@Audio1` is the soundtrack.
- **Tags are `@Image1`, `@Video1`, `@Audio1`**: capital first letter, no underscore. The node turns only that
  spelling into its references; `@video_1` would reach the model as plain text. `fill` warns about the wrong
  spelling.
- **Settings**: `resolution` 480P, 720P (default) or 1080P. `ratio` adaptive (default: the shape of the
  blockout), 16:9, 9:16, 1:1, 4:3, 3:4, 21:9. `duration` is a list choice, `"2"` to `"45"` or `"auto"`: `fill
  --duration` rounds up and writes it as text. `audio` on (sound made with the picture; same price off).
- **Limits**: the blockout must be 2 to 45 seconds at 24 to 60 fps, 240 to 4096 px a side, under 100 MB.
  Audio 2 to 45 seconds. Images at least 240 px a side, at most 8:1. A timeline longer than 45 seconds cannot
  be one render. A timeline shorter than 2 seconds: the references must still be 2 seconds, so before uploading
  pad them in the render folder: `ffmpeg -i <render folder>/blockout.mp4 -vf tpad=stop_mode=clone:stop_duration=2
  -t 2 <render folder>/blockout-2s.mp4`, and, only if there is audio, `ffmpeg -i <render folder>/audio.m4a -af apad
  -t 2 <render folder>/audio-2s.m4a` (no audio: `--audio none` as usual). Upload the padded files, fill with `--duration 2`, say in the prompt that the camera
  holds on the last framing, and trim the result back (SKILL.md step 3).
- **Price** (from the node, 2026-12-07; check `estimate_credits` for the card): output video per second
  $0.143 at 720P ($0.0715 480P, $0.286 1080P); Prime $0.2002 at 720P ($0.097 480P, $0.40 1080P). With a
  reference video, the input video seconds are billed too (the node shows a per-second range).
- **Prompt**: up to 25,000 characters. `happywan-reference.prompt.txt` is the user's original Seedance prompt
  (the armchair take) with its tags respelled for HappyWan. Adapt it exactly as references/prompt.md says.
  In the original the soundtrack is the audio of `@Video1` and there is one image; here the blockout is muted
  and the audio is `@Audio1`, so reword those lines. The prompt inside the JSON is a `[PLACEHOLDER]` skeleton.
- **Output**: the video, plus the last frame as a second output (not saved by this recipe).
- **Loader names** are `REPLACE-…` placeholders. Fill them with the names the upload returns.
- Not yet run for real from Blockout: note the time a render takes (`render.json` `seconds`) after the first one.
