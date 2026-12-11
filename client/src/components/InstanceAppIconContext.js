// Provides the current instance app icon and its setIcon updater.

import { createContext } from 'react';

export default createContext({ icon: 'classic', setIcon: () => {} });
