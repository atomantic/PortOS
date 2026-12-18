import tailwindcss from '@tailwindcss/postcss'
import stripColorMixPolyfill from './postcss.stripColorMixPolyfill.js'

export default {
  plugins: [
    tailwindcss(),
    // Tailwind has no option to drop its color-mix polyfill, so strip it afterwards.
    stripColorMixPolyfill(),
  ],
}
