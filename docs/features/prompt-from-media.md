# Prompt From Media

**Create prompt** analyzes a still or up to five chronological frames from a clip with the selected vision provider. This path sends no audio.

On the dedicated Prompt From Media page, **Try native video** is available for gallery MP4s. **Send clip to OpenAI** gives consent for that run to send the full clip and its audio to `api.openai.com`. A clip that records where it was filmed is sent as a copy without that location. The pilot uses GPT-6.3 Astra, accepts files up to 25 MiB, and requires an `OPENAI_API_KEY` in the server environment or install’s `.env`. The OpenAI project must allow hosted video processing. Charges accrue to that project. Both actions return the same editable prompt fields. Native results record zero locally sampled frames.

PortOS asks OpenAI to expire each upload after one hour and deletes the Files API object when analysis succeeds, fails, or is canceled. If the upload started, cancellation allows the upload request to finish so PortOS can obtain the ID it needs to delete the file. A lost upload response or a failed DELETE is reported as unconfirmed cleanup. File deletion and `store: false` do not establish deletion of service-side processing copies. See [OpenAI’s video understanding guide](https://developers.openai.com/api/docs/guides/tools-video-understanding#data-retention-and-file-lifecycle).

## Pilot evaluation

Generate a six-second, 30 fps blue field with a yellow square from 0.80 s through 1.33 s and a decaying 880 Hz chime from 0.94 s through 1.24 s.

```sh
ffmpeg -f lavfi -i 'color=c=blue:s=320x240:r=30:d=6' \
  -f lavfi -i 'aevalsrc=if(between(t\,0.94\,1.24)\,0.3*sin(2*PI*880*t)*exp(-8*(t-0.94))\,0):s=48000:d=6' \
  -vf "drawbox=x=120:y=80:w=80:h=80:c=yellow:t=fill:enable='between(t,0.8,1.33)'" \
  -c:v libx264 -pix_fmt yuv420p -c:a aac clip.mp4
```

The production `extractEvaluationFrames` sampler with `count = 5` and `timestamps: true` measured frame times of 0, 1.5, 3, 4.466667 and 5.966667 s. The center pixel was blue in all five JPEGs and yellow in a reference frame at 1.0 s. The audio left silence at 0.939937 s and returned at 1.240021 s (FFmpeg silence threshold of −40 dB). Frame extraction took 105 ms in this run. A local stills inference attempt returned HTTP 500.

| Measurement | Result |
| --- | --- |
| Stills input coverage | The sampler missed the square. The stills request carries no audio. |
| Native coverage and factuality | Pending a live GPT-6.3 Astra request. Check whether the answer identifies the square and chime without inventing camera moves, other sounds, or objects. Inspect the returned tool calls and media timestamps for coverage. |
| Parser validity | Mocked native output passed the production parser. Invalid JSON returned an error after file deletion. |
| End-to-end latency and metered cost | Pending live requests. Run both arms with the same model and targets. Send exactly the five sampled JPEGs for the stills arm and use hosted `video_read` for the native arm. Measure wall time from source preparation through completion, including upload and deletion for native. Record the response tier and usage for both arms. Apply the published rates to metered usage and record the project’s actual charge where available. |
| Files API cleanup | Mocks confirmed DELETE on success, failure, and cancellation and exercised failed deletion and lost upload responses. Live cleanup is pending. Record the provider’s deletion acknowledgement and verify that the file cannot be retrieved. |

The development install had no OpenAI API credential, so the live A/B remains open on [#22499](https://github.com/atomantic/PortOS/issues/22499). OpenAI documents billing for frames and audio at model input rates. See [OpenAI API pricing](https://developers.openai.com/api/docs/pricing).
