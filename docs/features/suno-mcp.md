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
- Audition the results with **Open result on Suno**. This feature neither
  downloads nor imports audio, requests no download scope, and cannot call
  Suno's download tool. If you decide to download a keeper through Suno,
  Suno's separate [download allowance](https://help.suno.com/en/articles/13926209)
  applies.

If submission returns an uncertain result, check your Suno library before
requesting another generation. Within the same open form, explicitly retrying
unchanged input reuses the original submission identifier. A reload or a
changed prompt starts a new request.

PortOS connects directly to [Suno's official MCP](https://suno.com/mcp).
An advertised tool schema must accept every submitted field, including the
idempotency identifier for generation. If it changes incompatibly, PortOS
refuses the submission rather than stripping input or trying a different tool.
