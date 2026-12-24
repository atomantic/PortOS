// Paths Vite may serve, shared by the dev server and test runner.
//
// The client folder is Vite's default. The song synth sources are added because the client
// reads them as text (`?raw`) to build its sandbox frame and AudioWorklet: Vite refuses a
// raw import from outside this list unless the same file happened to be imported as a
// module first, which made those imports depend on load order. The sidebar guide
// needs only the checked-in release notes folder, not access to the entire repository;
// it is allowed as a folder because Vite matches a single-file entry against the
// request id exactly, and the `?raw` query on that id never matches it. Its closing slash
// tells the test memo (docs/internal/TEST_MEMO.md) that this is a folder: a bare `.changelog`
// reads as a file name, which made the notes an input of every client test, so that each
// release ran all of them again.
import { resolve } from 'node:path';

const CLIENT_DIR = import.meta.dirname;

export const CLIENT_FS_ALLOW = [
  CLIENT_DIR,
  resolve(CLIENT_DIR, '../server/lib/songSynth'),
  resolve(CLIENT_DIR, '../.changelog/'),
];
