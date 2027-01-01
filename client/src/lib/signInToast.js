/** Shows a toast that also links to the live PortOS Browser tab to sign in on, when the server named one. */

import toast from '../components/ui/Toast';

export const signInToast = (type, text, livePath) => (livePath ? toast[type](text, { livePath }) : toast[type](text));
