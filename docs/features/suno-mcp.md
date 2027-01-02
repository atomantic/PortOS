# Suno in Music Designer

In **Music → Generate → Render → Suno**, choose **Connect Suno** and authorize
PortOS, then **Check available tools**. Use HTTPS or open PortOS on the same
computer for sign-in. The connection is encrypted and machine-local.

- **Create** sends the exact prompt above the form. With custom lyrics, the
  prompt is style guidance (up to 1,000 characters) and you can send a title.
  Without custom lyrics, Suno writes the style and words (up to 3,000 prompt
  characters).
- **Cover** or **Extend** depends on the tools your Suno account advertises.
  Search the library by title or style, or leave search blank for recent songs.
  Pick a finished source. Covers without lyrics are instrumental; **Use source
  lyrics** reuses Suno's recognized source lyrics if available. Extensions
  create a continuation, not a joined song. Work from the result in Suno to
  join it if desired.
- The **Create / Cover / Extend on Suno** button spends song-generation
  credits. Each click submits one request; Suno may return multiple
  variations. They are new songs in your Suno library, not replacements for
  the source. PortOS never publishes them or resubmits automatically.
- Audition the results with **Open result on Suno**, then choose **Import
  result** to add one to the draft track as a take. The draft keeps your title
  and lyrics. You stay on the page, so the other result can be imported as a
  second take; **Open in DAW** opens the track. An import runs as described in
  [Import a song by its link](#import-a-song-by-its-link), shows why if it
  fails, and can be cancelled. The MCP connection itself requests no download
  scope and never calls Suno's download tool; Suno's separate
  [download allowance](https://help.suno.com/en/articles/13926209) applies to
  what you download from Suno.

If submission returns an uncertain result, check your Suno library before
requesting another generation. Within the same open form, explicitly retrying
unchanged input reuses the original submission identifier. A reload or a
changed prompt starts a new request.

PortOS connects directly to [Suno's official MCP](https://suno.com/mcp).
An advertised tool schema must accept every submitted field, including the
idempotency identifier for generation. If it changes incompatibly, PortOS
refuses the submission rather than stripping input or trying a different tool.

## Import a song by its link

PortOS downloads the WAV through the signed-in PortOS Browser and checks the
song ID before it imports the file. This can take several minutes, because Suno
prepares a WAV on request. When Suno gives no WAV, PortOS takes the public audio,
or the sound of the public video, in its compressed format. A private song needs
the browser. A public link never spends a download unlock. When nothing works,
the message names the step that failed: sign in only when it says so, otherwise
try again, or download the WAV on Suno and upload it.

## DAW to Suno

**Suno** in a DAW session (`/music/daw/:sessionId`) loops a sketch through Suno
and back.

1. **Audio ingredient.** Set a 6–120 second loop range, choose lanes and
   **Bounce ingredient** (WAV or MP3). The bounce is the normal DAW bounce of
   that range. PortOS refuses a silent bounce and records the rest on the
   session's ingredients, each with a download link.
2. **Prompt.** Write the style prompt. Tempo, key, meter and the lane names are
   chips you switch on or off. **Sent to Suno exactly** shows the composed text,
   built by the same code the server sends with, and its length against Suno's
   1,000-character style limit. A longer style is refused, not cut. Lyrics are
   optional. Blank lyrics make an upload, a create or a cover instrumental. An
   extension with blank lyrics continues the source song's own, so a source
   with vocals keeps singing. The title is sent in every mode.
3. **Send.** Every send spends Suno credits and makes private drafts in your
   Suno library.
   - **Upload the ingredient (PortOS Browser)** opens Suno Create in the PortOS
     Browser, where you are signed in to Suno. It attaches the ingredient, fills
     style, lyrics and title, and presses Create. It stops with a named error if
     Suno shows a CAPTCHA or challenge (`SUNO_CAPTCHA`), asks you to sign in
     (`SUNO_SIGN_IN_REQUIRED` or `PUBLISH_LOGIN_REQUIRED`), reports too few
     credits (`SUNO_CREDITS`) or refuses on content policy
     (`SUNO_CONTENT_POLICY`). It never tries to get past a challenge, and
     presses Create at most once. After Create it keeps watching for 90
     seconds, so a "verify you are human" check you pass in that time still
     yields the drafts. If no draft appears, the error says either that Suno did
     not receive the request (trying again is safe) or that it may have (check
     your Suno library first). If Suno
     never shows the audio as attached (`SUNO_UPLOAD_NOT_ATTACHED`), finish by
     hand. Sending the same request again after its drafts were recorded returns
     those drafts instead of creating more.
   - **Create, Cover or Extend (Suno MCP)** sends through the connection above.
     Cover and Extend take a song link, or one of the Suno songs the session's
     lanes were imported from. MCP sends no audio. An explicit retry of
     unchanged input reuses the request's idempotency key. The connection still
     requests no download scope.
   - **By hand:** download the ingredient, **Copy style & lyrics** and **Open
     Suno Create**, then upload it yourself. This needs no browser automation.
4. **Bring a result back.** Each upload's drafts are listed with their
   suno.com links. **Import to lane** imports a song (or any pasted Suno link)
   as a new song or a new take of one (**Import as**, preset to the open track),
   and adds it as a lane. The take keeps the Suno song ID, so the same song is
   never stored twice. With **Match the session tempo** on,
   PortOS measures the song's tempo and sets the clip's playback rate to
   `session BPM / song BPM` when the two are within 15%. **Split vocals** then
   separates the imported song into vocal and instrumental lanes.

Publishing stays yours. PortOS never presses Publish or Share, and never changes
a song's visibility, on either path. Publish a draft on suno.com yourself.
