// Directories Vite may serve files from, shared by the dev server and the test runner.
//
// The client folder is Vite's default. The song synth sources are added because the client
// reads them as text (`?raw`) to build its sandbox frame and AudioWorklet: Vite refuses a
// raw import from outside this list unless the same file happened to be imported as a
// module first, which made those imports depend on load order.
import { resolve } from 'path';

const CLIENT_DIR = import.meta.dirname;

export const CLIENT_FS_ALLOW = [CLIENT_DIR, resolve(CLIENT_DIR, '../server/lib/songSynth')];
