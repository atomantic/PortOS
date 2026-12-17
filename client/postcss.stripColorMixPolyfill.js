// Tailwind v4 wraps every color-mix() utility in a pre-2023 polyfill: a fallback
// declaration followed by `@supports (color:color-mix(in lab, red, red))` holding
// the real value. Every supported browser (Safari 16.4+, Chrome/Edge 111+,
// Firefox 113+) satisfies that query, so the fallback never wins. Unwrap the
// query and drop the fallback it shadows; the value that applied stays unchanged.
const COLOR_MIX_SUPPORTS = /^\(\s*color\s*:\s*color-mix\(\s*in lab,\s*red,\s*red\s*\)\s*\)$/;

const declProps = (container) =>
  new Set((container.nodes ?? []).filter((n) => n.type === 'decl').map((n) => n.prop));

// Remove from `prev` the declarations whose property the unwrapped block redefines.
function dropShadowedDecls(prev, props) {
  for (const node of [...prev.nodes]) {
    if (node.type === 'decl' && props.has(node.prop)) node.remove();
  }
  if (prev.nodes.length === 0) prev.remove();
}

function stripColorMixPolyfill() {
  return {
    postcssPlugin: 'portos-strip-color-mix-polyfill',
    AtRule: {
      supports(atRule) {
        if (atRule.name !== 'supports' || !COLOR_MIX_SUPPORTS.test(atRule.params.trim())) return;
        // `.a{x:fallback;@supports(...){x:modern}}` nests declarations in the rule.
        const parent = atRule.parent;
        if (parent?.type === 'rule') {
          const props = declProps(atRule);
          for (const node of [...parent.nodes]) {
            if (node === atRule) break;
            if (node.type === 'decl' && props.has(node.prop)) node.remove();
          }
        }
        // `.a{x:fallback}@supports(...){.a{x:modern}}` repeats the selector as a sibling.
        for (const child of atRule.nodes ?? []) {
          if (child.type !== 'rule') continue;
          const prev = atRule.prev();
          if (prev?.type === 'rule' && prev.selector === child.selector) {
            dropShadowedDecls(prev, declProps(child));
          }
        }
        atRule.replaceWith(atRule.nodes);
      },
    },
  };
}
stripColorMixPolyfill.postcss = true;

export default stripColorMixPolyfill;
