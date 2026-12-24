# Project voice-over

Music Video and Creative Director share a timeline for spoken lines. Open **Project settings → Audio → Voice-over** in Music Video, or **Overview → Voice-over** in Creative Director. A Creative Director project can use this lane from its first draft, including projects created independently of Pipeline.

1. Choose **Add line**, or use a scene suggestion from the Music Video planner or Creative Director treatment. A suggestion becomes audible once you choose a voice and save it.
2. Write the spoken text, select a local catalog voice and use the play button to hear a sample. Install missing engines or download Piper voices in **Settings → Voice**. Available engines follow the local Pipeline catalog. Existing Kokoro references display a retirement message.
3. Drag the line's slider or enter its start time in seconds. Music Video also offers **Snap to beat** and **Snap to downbeat** when the selected track has a beat analysis. Zero is the start of the song, after any cold open.
4. Set the line gain and choose whether it ducks the background. The default dips the background by 8 dB during speech with a 150 ms attack and 400 ms release. Overlapping lines share the dip.
5. **Save lines** voices changed text or voice selections. **Preview mix here** plays up to 30 seconds around a placement. **Regenerate line** retries a missing engine or requests a fresh take. Moving a line or changing its gain reuses its measured WAV.

Music Video places speech over the mixed song and sound design in footage, composed and composition-document finals. Existing publish-kit loudness settings apply to the result. Creative Director mixes project lines with placed Pipeline dialogue when a source issue supplies it. Its standalone Video workspace keeps the selected silent-output mode silent. In a preview, a failed local voice leaves other lines and the soundtrack playable. Its message appears beside the line. A final makes the voices first and is refused, with the line and the reason, when a line within its length has none. A Creative Director project pauses instead: correct the line and press **Resume**, and no scene renders again.

## API

Set `voiceOverLines` when creating a project, or PATCH the project at `/api/music-video/:id` or `/api/creative-director/:id`. The array replaces the saved lane. Send an empty array to clear it.

```json
{
  "voiceOverLines": [
    { "id": "intro", "text": "The curtain rises.", "voice": "piper:example", "startSec": 2, "gainDb": 0, "duck": true }
  ]
}
```

Use a voice ID returned by `GET /api/pipeline/tts/voices`. `POST /api/pipeline/tts/voice-over` accepts `{ "lines": [...] }` and returns the line IDs, cached filenames and durations, or a line-specific error. Supply `regenerateId` for a fresh take, or `inspect: true` to read local cache status. `POST /api/music-video/:id/voice-over/preview` and `POST /api/creative-director/:id/voice-over/preview` accept `{ "startSec": 0 }` and return an AAC audio preview of the saved project.
