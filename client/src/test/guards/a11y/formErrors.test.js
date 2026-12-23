/**
 * Accessibility conventions: form validation errors must be programmatically bound
 * to their inputs via `FormField`'s `error` prop, `aria-invalid`, or `aria-describedby`
 * (WCAG 2.2 SC 3.3.1 Error Identification & SC 1.3.1 Info and Relationships).
 * Shared scanner: `src/test/a11yScan*.js`; rule overview in `a11yScanCore.js`.
 */
import { describe, it, expect } from 'vitest';
import { trackedJsxFiles, maskedSourceOf, forEachOpeningTag, lineOf } from '../../a11yScanCore.js';
import { maskComments } from '../../a11yScanNames.js';
import {
  ERROR_TEXT_HOST_TAGS,
  guardExpressionBefore,
  guardsOnError,
  tagAttributes,
} from '../../a11yScanRules.js';

const FORM_CONTAINER_TAGS = new Set(['form', 'fieldset']);
const FORM_CONTROL_TAGS = new Set(['input', 'select', 'textarea', 'LimitedTextarea']);

// Legacy form files that render validation/submission errors inside a <form> or <fieldset>
// without yet wiring FormField `error`, `aria-invalid`, or `aria-describedby`.
// This allowlist only shrinks: migrate a file and delete its row here.
const PREEXISTING_UNBOUND_FORM_ERROR_ALLOWLIST = new Set([
  'src/components/PaletteActionForm.jsx',
  'src/components/apps/JiraConfigPanel.jsx',
  'src/components/brain/watches/SourceWatchDrawer.jsx',
  'src/components/catalog/CatalogIdentityPanel.jsx',
  'src/components/cos/PersistentMindCuratedMemories.jsx',
  'src/components/cos/PersistentMindMaintainerControls.jsx',
  'src/components/cos/mind/MindAnnotationDrawer.jsx',
  'src/components/cos/mind/MindComposer.jsx',
  'src/components/cos/tabs/MemoryEditModal.jsx',
  'src/components/eidoverse/EidoverseControllersPanel.jsx',
  'src/components/eidoverse/EidoverseFoundationsPanel.jsx',
  'src/components/explorer/ExplorerSaveForm.jsx',
  'src/components/feature-agents/ConfigTab.jsx',
  'src/components/film/refine/FilmReferenceTake.jsx',
  'src/components/github/GitHubDeploymentReview.jsx',
  'src/components/media/ClipRefinementForm.jsx',
  'src/components/media/VideoGifExport.jsx',
  'src/components/messages/SlackBridgeControls.jsx',
  'src/components/models/ModelAbuseGuardPanel.jsx',
  'src/components/music/studio/SectionEditor.jsx',
  'src/components/musicVideo/CreditsOutroPanel.jsx',
  'src/components/musicVideo/LyricsPanel.jsx',
  'src/components/musicVideo/MakingOfCaptureModal.jsx',
  'src/components/musicVideo/StoryWorkbench.jsx',
  'src/components/musicVideo/cast/CastAndSetsItemActions.jsx',
  'src/components/musicVideo/scene/SceneGreyboxReference.jsx',
  'src/components/musicVideo/scene/SceneImageTreatments.jsx',
  'src/components/prompts/AgentSkillsEditor.jsx',
  'src/components/providers/FleetProviderSetup.jsx',
  'src/components/providers/MoaPresetsSection.jsx',
  'src/components/review/RequiredCiMigrationApproval.jsx',
  'src/components/voice/ProjectVoiceOver.jsx',
  'src/pages/CreateApp.jsx',
  'src/pages/CreativeLibrary.jsx',
  'src/pages/MediaModels.jsx',
  'src/pages/RunwayCreative.jsx',
  'src/pages/Templates.jsx',
]);

function isFormValidationGuard(expression) {
  if (!expression) return false;
  return guardsOnError(expression) || /^!\s*valid[A-Z_]/i.test(expression) || /\binvalid\b/i.test(expression);
}

function hasFormErrorBinding(nodes) {
  for (const node of nodes) {
    if (!node.tag) continue;
    const { names } = tagAttributes(node.tag);
    if (node.name === 'FormField' && names.has('error')) return true;
    if (names.has('aria-invalid') || names.has('aria-describedby')) return true;
  }
  return false;
}

function unboundFormErrorNodes(src) {
  if (!src.includes('<form') && !src.includes('<fieldset')) return [];
  const nodes = [...forEachOpeningTag(src)];
  if (!nodes.some((node) => FORM_CONTROL_TAGS.has(node.name))) return [];
  if (hasFormErrorBinding(nodes)) return [];

  const unbound = [];
  for (const node of nodes) {
    if (!ERROR_TEXT_HOST_TAGS.has(node.name) && node.name !== 'Banner') continue;
    const expression = guardExpressionBefore(src, node.index);
    if (!isFormValidationGuard(expression)) continue;
    for (let parent = node.parent; parent; parent = parent.parent) {
      if (FORM_CONTAINER_TAGS.has(parent.name)) {
        unbound.push(node);
        break;
      }
    }
  }
  return unbound;
}

describe('a11y conventions: formErrors', () => {
  it('flags form error renders without FormField error, aria-invalid, or aria-describedby', () => {
    const probe = (src) => unboundFormErrorNodes(src).map(({ index }) => lineOf(src, index));

    // Unlinked error inside <form> or <fieldset> is flagged.
    expect(probe('<form><input type="password" />{error && <div role="alert">{error}</div>}</form>')).toEqual([1]);
    expect(probe('<fieldset><input type="date" />{!validRange(s) && <p>Invalid range</p>}</fieldset>')).toEqual([1]);
    expect(probe('<form><textarea />{submitError && <Banner tone="error">{submitError}</Banner>}</form>')).toEqual([1]);

    // Programmatic bindings via FormField `error`, `aria-invalid`, or `aria-describedby` pass.
    expect(probe('<form><FormField label="Password" error={error}><input type="password" /></FormField></form>')).toEqual([]);
    expect(probe('<form><input aria-invalid={Boolean(error)} />{error && <p role="alert">{error}</p>}</form>')).toEqual([]);
    expect(probe('<fieldset><input aria-describedby="err" />{!validRange(s) && <p id="err">Invalid</p>}</fieldset>')).toEqual([]);

    // Quoted attribute values cannot forge an exemption.
    expect(probe('<form><input placeholder="aria-invalid aria-describedby" />{error && <p role="alert">{error}</p>}</form>')).toEqual([1]);

    // Negated error guards (success path) and commented-out JSX are not flagged.
    expect(probe('<form><input />{!error && <p>All good</p>}</form>')).toEqual([]);
    expect(probe(maskComments('<form><input />{/* {error && <p>{error}</p>} */}</form>'))).toEqual([]);
    // A form with no controls is not a form-input error binding gap.
    expect(probe('<form>{error && <p role="alert">{error}</p>}</form>')).toEqual([]);

    const offenders = [];
    for (const file of trackedJsxFiles()) {
      if (PREEXISTING_UNBOUND_FORM_ERROR_ALLOWLIST.has(file)) continue;
      const src = maskedSourceOf(file);
      const nodes = unboundFormErrorNodes(src);
      if (nodes.length > 0) {
        offenders.push(`${file}:${lineOf(src, nodes[0].index)}`);
      }
    }
    expect(
      offenders,
      'Form renders validation errors without FormField `error`, `aria-invalid`, or `aria-describedby` '
      + '(WCAG 2.2 SC 3.3.1 / SC 1.3.1) — use <FormField error={...}> or bind aria-invalid + aria-describedby:\n'
      + offenders.join('\n'),
    ).toEqual([]);
  });

  it('keeps no stale entries in PREEXISTING_UNBOUND_FORM_ERROR_ALLOWLIST', () => {
    const tracked = new Set(trackedJsxFiles());
    const stale = [];
    for (const file of PREEXISTING_UNBOUND_FORM_ERROR_ALLOWLIST) {
      if (!tracked.has(file) || unboundFormErrorNodes(maskedSourceOf(file)).length === 0) {
        stale.push(file);
      }
    }
    expect(
      stale,
      'PREEXISTING_UNBOUND_FORM_ERROR_ALLOWLIST entries that are now bound or removed — delete them:\n'
      + stale.join('\n'),
    ).toEqual([]);
  });
});
