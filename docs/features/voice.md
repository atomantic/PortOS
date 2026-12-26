# Voice Mode

Open **Voice Call → Set up voice**, or **Settings → Voice → Open guided setup**. Choose your Voice brain, speech engine, voice and microphone setup. Use **Install Piper** if the runtime or selected voice is missing, then test the voice before you call. Realtime speech-to-speech and the animated avatar are optional. Local Whisper uses `portos-whisper` on loopback. PortOS starts it with a private `--request-path` prefix it generates, so a web page on the same machine gets 404. A build without that flag starts as before, and a server you run yourself needs no key. Browser speech recognition may use the browser vendor's cloud service. Select local Whisper, local speech synthesis and a local language model when you need an offline conversation.

## Talk and listen

- In the voice widget, hold the microphone or configured hotkey to talk and release to send. Switch to hands-free to send when you stop speaking. Speak over a reply or press Stop to interrupt audio.
- Open **Voice Call** from the mobile top bar or command palette, or **Open call console** from the widget. It shares the microphone, voice and conversation with the widget. **End** closes the microphone and stops output without submitting an unfinished recording.
- Voice lookups can show up to three source cards beneath the answer in the call console and handset. Select a card to open the exact goal, capture or other supported record. Realtime calls show cards with the corresponding lookup result.
- For a generated avatar on Apple Silicon with macOS 26+, use **Voice Call → Avatar setup**. Review and accept the linked checkpoint terms, then install and start AvatarForcing. While running, AvatarForcing continuously animates the operator across waiting, listening, thinking, and speech turns (and pauses under `prefers-reduced-motion` or hidden tabs). Before setup or when stopped, the portrait stays still and voice playback remains available. Once installed, AvatarForcing starts on its own when you open Voice Call or the full voice widget, so calls open with the live avatar. Stop it to release the GPU; calls then keep the still portrait until you press Start again.
- **Avatars and channels.** The transceiver has six channels; its channel key steps through them, and each channel wears an avatar on the viewfinder (AvatarForcing animates the active channel's face). Manage them under **Voice Call → Avatars & channels**: generate an avatar with your saved Image Gen settings, optionally searching Media History by name or keyword for a reference image, or add a gallery image directly. Open an avatar thumbnail to use the standard **Edit** or **Refine Prompt** actions; new renders land in Avatars without changing channel assignments. Avatars live in the **Avatars** media collection, so they federate to your other machines with that collection; channel names and assignments stay on each machine. A centered, front-facing face animates best.

- **Rigged 3D (experimental).** In **Voice Call → Avatars & channels**, choose an existing gallery portrait or generate a new one, then open **Make or select a rigged avatar**. Link/create a Catalog character, estimate relative depth locally, optionally derive approximate normals, and choose the modeling agent and model. Review the exact task and queue it. The selected agent can read the reference assets; no automatic image/video generation or paid renders are requested. Choose and validate the returned Catalog GLB, then select **Rigged 3D** as the channel's renderer. The still portrait is preserved as a fallback. A compatible self-contained GLB must have named OpenXR mouth, tongue and blink morph targets; the authoring brief requests a complete GNM-compatible face with head/neck/eye joints and verifies posed renders. A single image does not establish true side/back geometry. For best likeness use consistent multiple reference views and restrict movement to small head turns.
- **Local speech motion:** the rigged renderer uses HeadAudio's compact, MIT-licensed English acoustic classifier in a browser AudioWorklet to estimate speech shapes from the existing assistant audio. It does not buffer playback for generated frames or change the TTS voice; audio still works without WebGL, while loading, on errors, or with reduced motion. The renderer pauses while hidden. The separate AvatarForcing runtime remains available and existing channels retain Automatic (AvatarForcing if running) unless changed. Stop AvatarForcing from Video feed if its warm model is no longer needed. Rig assets are Catalog model media and may be missing on peers until model sync is enabled; they then fall back to the portrait. This is an experimental first portrait renderer, not a claim of photorealistic 360° reconstruction or perfect multilingual lip sync.

- With the fast path enabled, navigation commands can resolve in the browser. Simple requests can use Chrome's on-device model on supported installs. Other requests use the configured server model.

## Realtime speech-to-speech calls

On Apple Silicon with macOS 14 or later, **Voice Call → Realtime voice** runs a local full-duplex voice model instead of the speech-to-text, language model and speech pipeline. It decides when you have finished, starts speaking about half a second to a second later, and stops within about 0.1 s when you talk over it. When a request needs a lookup or an action, it says a short lead-in and hands the task to your regular Voice model and tools as a text-only turn, then speaks the result.

- In **Voice Call → Realtime voice**, select a model size and click **Install Sophon**. On supported Apple Silicon Macs, PortOS prepares isolated Python, installs hash-locked dependencies, fetches checksum-verified [Sophon-Realtime](https://github.com/adventists-ai/sophon-realtime) Mac engine files (Apache-2.0), and downloads the selected pinned Hugging Face model. It does not execute the upstream installer. The panel shows progress and lets you cancel and retry without starting a call. The default install path is `~/.portos/sophon-mac` (`voice.realtime.home`); existing manual installs remain usable.
- Pick **32B** (about 24 GB on disk and about 26 GB of memory during a call, more knowledgeable) or **4B** (about 9 GB, fastest). The first call loads the model in about a minute. It stays loaded between calls and is freed after 10 idle minutes.
- On speakers, the browser sends the voice a playback reference with each 20 ms microphone frame. The reference is what the speaker actually played over the same span, after volume and mute, timed to the microphone capture. While its reply plays, the voice raises its speech threshold by that loudness, so echo left after the browser's echo cancellation does not cut the reply. Speaking louder than the echo still interrupts it. The browser's echo canceller remains the only echo-cancellation stage. Browsers without an AudioWorklet output tap or `getOutputTimestamp` use echo cancellation alone, and then speaker echo can still interrupt a reply. Headphones avoid echo entirely. The reference stays in the call's audio stream and is never stored.
- You can interrupt a reply for as long as you can hear it, including the tail of a reply the voice has finished generating while the browser or avatar is still playing it. The voice remembers only the part you heard.
- It runs on the same GPU as your Voice model and AvatarForcing. Stop AvatarForcing during realtime calls for the fastest replies.
- The sidecar (`scripts/ml/sophon/portos_sophon.py`) listens on loopback port 5569 only, behind a per-launch token.

## Where microphone audio goes

- **Whisper** sends recordings to your PortOS install, which transcribes them on that computer.
- **Browser speech** (Web Speech API) may send recordings to the browser maker's speech service. PortOS asks the browser for on-device recognition (`SpeechRecognition.available` with `processLocally: true`) and uses it when an on-device language pack is ready. Settings → Voice shows which applies to the current browser and offers **Install on-device speech** when a pack can be downloaded. Nothing downloads without that click.
- With browser speech, a Voice Call turn is sent once the live transcript has held still for the **End-of-speech pause** in Settings → Voice, without waiting for the browser's own final result. The browser starts listening again right after each turn.
- The Brain inbox microphone button always uses browser speech, whatever the engine setting, with the same on-device preference.

A first-time guided setup starts with Whisper selected. An install that has used Voice keeps its engine.

## Local speech models

The guided setup prepares the selected Whisper model and installs Piper when requested. Advanced settings still offer **Save & Reconcile**. Managed Whisper models live in `~/.portos/voice/models/` and Piper voices in `~/.portos/voice/voices/`. A Piper voice needs both its ONNX and its companion JSON. If Settings reports **Incomplete**, use **Save & Reconcile** or re-download from the voice picker. Boot only checks what's present. Keep hand-installed files in their own directory.

On Apple Silicon, the matching CoreML encoder can speed up local Whisper when the installed whisper.cpp supports it. Check the Settings status before enabling it. If the microphone is silent, check browser and OS permissions, input selection, and access via loopback or HTTPS. If speech is recognized but there is no reply, check the selected language model and speech engine separately.

## FaceTime Audio and meetings

Enable **FaceTime Audio** under **Settings → Features** on the Mac running PortOS. PortOS compiles its call helper (macOS opens the Command Line Tools installer first if they are missing); grant `facetime-ax-v2` Accessibility permission. For two-way call audio, press **Install call audio** in **Settings → Voice**: Homebrew downloads BlackHole and macOS asks for your Mac password to install it. Turning the feature off removes the helper, and BlackHole too when PortOS installed it. In **Settings → Voice**, add the target name and phone number in E.164 format or email, then use **Probe** or **Test call**.

If you previously installed `facetime-ax`, press **Install helper** in **Settings → Voice** and grant `facetime-ax-v2` Accessibility permission. The updated helper receives contact details over standard input.

To carry the conversation, install BlackHole through the setup prompt or your package manager. Set FaceTime output to **BlackHole 16ch** and its microphone to **BlackHole 2ch**, both at 48 kHz. Use **Check setup** in Voice settings. Open `/voice/call-host` in a browser on this Mac, press **Attach call host**, then verify both directions with the meter and test tone. Keep that tab open during calls. Call transcripts go into the daily journal. Call audio stays unrecorded.

**Automatically answer incoming calls** is off by default and answers only the configured identity with an attached call host. The separate Persistent Mind call grant and critical-notification escalation are also off by default. They share quiet hours and a maximum of three calls in 24 hours, at least 30 minutes apart. See [Persistent Mind phone calls](./persistent-mind-continuous-play.md#persistent-mind-phone-calls).

For meeting capture, route the meeting's output to BlackHole 16ch and open **Capture system audio** at `/voice/call-host?mode=capture`. Start and stop capture there. PortOS uses Whisper to append the transcript to the daily journal and Brain inbox without a model analysis call. A call and capture cannot run together.

## Creative Catalog voice designs

Open **Create → Catalog → Voices** to keep an instance-local library of named, editable performance directions. Write one by hand or pick an AI provider, describe the qualities you want, and draft or refine an original voice. The draft does not save until you confirm it. The model gets only your brief, current direction and refinement notes plus the visible prompt instructions; it does not read your cast or recordings. Copy the direction to use in other tools.

In a cast member’s **Voice → Voice canon**, **Choose from voice library** copies the direction into the character as an unapproved candidate. That copy follows the character’s normal save and sync behavior. It does not change the assigned speaking voice, and later library edits do not change the character. To hear it, open **Audition in Voice Studio** and explicitly generate a preview. Voice Studio saves previews and their controls separately.

The library is stored in the instance’s PostgreSQL database and travels with its database backups. It stays outside catalog federation.

## Record and edit voice samples

Open **Create → Voice Studio**. Use **Layout** to switch between the full studio, a wider bank of controls and a view for comparing outputs. You can drag the tabs and resize the panels like the Music DAW and Film Editor.

1. **Record** a clean, solo performance, **Upload audio** in a format your browser can decode, or choose **Generate**. Record over HTTPS or on localhost. Takes can be 0.1 seconds to 2 minutes long, up to 64 MB.
2. To generate a take, enter a line and choose a Piper or Qwen3-TTS voice, or describe the voice and set a variation seed in AuK. **Generate base** runs the selected local engine. You can also open a saved AuK preview and choose **Edit this recording**.
3. Trim the source to the phrase you want. Turn on **Loop** and switch between **A · Original** and **B · Edit** (or press **Space** to play and pause). Try a categorized starting sound or **Vary**, then shape **Character** (**Pitch**, **Formants**, **Pace**, **Sub-octave**), **Modulation** (**Vibrato**, **Tremolo**, **Chorus**, **Robot ring**), **Tone & grit** (**Warmth**, **Presence**, **Air**, **Grain**, **Bitcrush**), **Space & comms** (**Radio filter**, **Ambience**), and **Clean up & level** (**Low cut**, **De-esser**, **Compression**, **Output gain**). Click any changed value, section **Clear**, or active modulation chip under the transport to reset it.
4. Set **Voice name** in the editor header and **Output name** beside **Save output**; you can rename any saved voice or output take inline afterward. **Save output** keeps the full base and up to 48 edited WAVs with their controls. **Recall** restores an edit and its trim. **New take** applies those controls to another performance, including a new line with the same generator settings. Deleting a saved AuK source also removes sample projects made from its preview.

Download the original or any output as a **48 kHz mono, 16-bit PCM WAV**. The base is the full decoded recording in that format. The **WAV** button beside **Save output** also exports an unsaved edit. Audio stays on your browser and PortOS instance. For external training, use only permitted voices and check the destination’s requirements before uploading. Voice Studio does not submit samples or train a model.

## Character Voice Studio

Open **Create → Voice Studio → Design & cast** to draft and audition voices. Assign an approved library reference to a universe character to copy it into a separate character voice profile. Library edits leave the cast voice intact. Deleting a source voice also removes its assigned copies, local reference files and render provenance. Dialogue audio already saved in projects stays there. Voice profiles and references stay local.

On Apple Silicon, **Set up AuK locally** requires `uv`, network access and at least 40 GB free. After explicit setup, preview the voice with your timbre, accent and delivery directions. Adjust pitch and pace when needed, then listen for intelligibility and clipping before assigning a version.
