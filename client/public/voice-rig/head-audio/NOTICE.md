# HeadAudio (optional voice rig speech analysis)

MIT-licensed worklet source (lint-compatible whitespace, own-property check, switch scoping and unused parameters) and fixed English mixed acoustic classifier data
from [met4citizen/HeadAudio](https://github.com/met4citizen/HeadAudio/tree/fda35c9b21197001787ddebdc877e0cd05ffc52e)
at revision `fda35c9b21197001787ddebdc877e0cd05ffc52e`.
Only the same-origin worklet, its mathematical dependencies and the 39 fixed classifier prototypes are present. The original 14,352-byte
classifier binary is transcribed losslessly as JSON for reviewability (each 92 float
record: big-endian header bytes 5 and 7 for group and viseme, followed by
12 little-endian float32 means and 78 inverse-covariance entries). No trainer, remote demos, hosted TTS, runtime network code,
external script loads or npm packages. The code is fetched by the browser only
while a rigged avatar is active.

SHA-256 of pinned upstream `dist/model-en-mixed.bin`:
`0358f68989b5861f9b7d18871b010fa6cbf88a53bda4954a954d8c548bbcf251`.
