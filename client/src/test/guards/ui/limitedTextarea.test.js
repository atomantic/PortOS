// @vitest-environment node
/**
 * Rule: Textareas preserve the complete input and show their limit with LimitedTextarea.
 * Checks explicitly written JSX attributes. It cannot resolve prop spreads or dynamic component tags.
 */

import { describe, expect, it } from 'vitest';
import { forEachOpeningTag, lineOf, rawSourceOf, trackedSourceFiles } from '../../a11yScanCore.js';
import { tagAttributes } from '../../a11yScanRules.js';

const TEXTAREAS = new Set(['textarea', 'AutoSizeTextarea', 'BlurCommitTextarea', 'LimitedTextarea']);

function cappedTextareas(source) {
  return [...forEachOpeningTag(source)].filter(({ name, tag }) =>
    TEXTAREAS.has(name) && tagAttributes(tag).names.has('maxLength'));
}

// Existing fields outside the Music Video slice. Remove entries as their fields migrate.
const remaining = new Map([
  ['src/components/GenericIngredientFields.jsx', 1],
  ['src/components/PaletteActionForm.jsx', 1],
  ['src/components/dashboard/widgets/QuickBrainCapture.jsx', 1],
  ['src/components/VoiceExemplarEditor.jsx', 1],
  ['src/components/apps/EditAppDrawer.jsx', 1],
  ['src/components/apps/LaunchVideoPanel.jsx', 2],
  ['src/components/apps/LayeredIntelligenceTab.jsx', 1],
  ['src/components/apps/tabs/IssueRunSettingsBar.jsx', 1],
  ['src/components/blenderModels/BlenderModelReferenceSlot.jsx', 1],
  ['src/components/brain/IdeaWorkbench.jsx', 2],
  ['src/components/brain/RepoStudyFields.jsx', 1],
  ['src/components/brain/links/LinkQuickAddForm.jsx', 1],
  ['src/components/brain/tabs/InboxTab.jsx', 1],
  ['src/components/brain/tabs/ThreadsTab.jsx', 1],
  ['src/components/catalog/CatalogDesignPanel.jsx', 3],
  ['src/components/catalog/CatalogFormsEditor.jsx', 1],
  ['src/components/catalog/CatalogLooksPanel.jsx', 2],
  ['src/components/catalog/CatalogReferenceReview.jsx', 1],
  ['src/components/catalog/CatalogUniversePanel.jsx', 1],
  ['src/components/catalog/GreyboxAiDraftCard.jsx', 1],
  ['src/components/catalog/LookAroundPanel.jsx', 1],
  ['src/components/catalog/PhotorealLookSection.jsx', 1],
  ['src/components/catalog/VoiceDesignEditor.jsx', 3],
  ['src/components/character/CharacterEvolutionLens.jsx', 1],
  ['src/components/codeAnimation/BriefInputSection.jsx', 5],
  ['src/components/codeAnimation/CodeAnimationCodeScore.jsx', 1],
  ['src/components/codeAnimation/CodeAnimationSoundtrack.jsx', 1],
  ['src/components/codeAnimation/ProductionProjectForm.jsx', 2],
  ['src/components/codeAnimation/ReferenceAssetsSection.jsx', 1],
  ['src/components/continuity/ContinuityEntityEditor.jsx', 1],
  ['src/components/cos/tabs/TeachRunSkill.jsx', 3],
  ['src/components/cos/tabs/schedule/MusicVideoAutopilotSettings.jsx', 1],
  ['src/components/creative-commission/CommissionConfigForm.jsx', 1],
  ['src/components/creative-director/DirectiveComposer.jsx', 1],
  ['src/components/creative-director/VideoDraftDrawer.jsx', 2],
  ['src/components/creative-director/VideoReviewPanel.jsx', 1],
  ['src/components/creative-director/VideoShotEditor.jsx', 1],
  ['src/components/creative/CreativeRefinement.jsx', 2],
  ['src/components/digital-twin/tabs/PersonasTab.jsx', 1],
  ['src/components/explorer/ExplorerFocus.jsx', 1],
  ['src/components/explorer/ExplorerSaveForm.jsx', 1],
  ['src/components/explorer/ExplorerStart.jsx', 1],
  ['src/components/games/GameFeedback.jsx', 1],
  ['src/components/github/GitHubDeploymentReview.jsx', 1],
  ['src/components/meatspace/post/RhetoricTrainer.jsx', 1],
  ['src/components/media/LightboxNoteEditor.jsx', 1],
  ['src/components/media/LightboxPromptSection.jsx', 1],
  ['src/components/models/DecideTryForm.jsx', 1],
  ['src/components/models/LayaMlxPanel.jsx', 1],
  ['src/components/moodBoard/MoodBoardAddPanel.jsx', 1],
  ['src/components/moodBoard/MoodBoardDemoRefine.jsx', 1],
  ['src/components/moodBoard/MoodBoardGeneratePanel.jsx', 1],
  ['src/components/moodBoard/MoodBoardItemCard.jsx', 1],
  ['src/components/moodBoard/MoodBoardPromptEditor.jsx', 2],
  ['src/components/music/AlbumsManager.jsx', 1],
  ['src/components/music/ChiptunePanel.jsx', 1],
  ['src/components/music/MusicCodeStudio.jsx', 1],
  ['src/components/music/TracksManager.jsx', 2],
  ['src/components/music/studio/StudioEditor.jsx', 1],
  ['src/components/persona/PersonaMasterDetail.jsx', 1],
  ['src/components/pipeline/CanonCard.jsx', 3],
  ['src/components/pipeline/SeriesReviewPanel.jsx', 1],
  ['src/components/pipeline/arcCanvas/ArcContent.jsx', 3],
  ['src/components/pipeline/arcCanvas/DeriveFromManuscriptPreview.jsx', 3],
  ['src/components/pipeline/arcCanvas/SeasonEditor.jsx', 1],
  ['src/components/pipeline/arcCanvas/SeriesDesignEditor.jsx', 1],
  ['src/components/pipeline/arcCanvas/TickingClockEditor.jsx', 1],
  ['src/components/pipeline/arcCanvas/VolumeCoverEditorBox.jsx', 1],
  ['src/components/pipeline/editorial/EditorialCustomCheckForm.jsx', 1],
  ['src/components/pipeline/series/BibleSidebar.jsx', 4],
  ['src/components/pipeline/series/FactReferenceSection.jsx', 1],
  ['src/components/pipeline/stages/AudioCuesSection.jsx', 1],
  ['src/components/pipeline/stages/AudioDialogueLines.jsx', 1],
  ['src/components/pipeline/stages/AudioMusicSection.jsx', 1],
  ['src/components/pipeline/stages/ComicPagesStage.jsx', 1],
  ['src/components/pipeline/stages/ComicScriptStage.jsx', 2],
  ['src/components/pipeline/stages/StoryboardsStage.jsx', 2],
  ['src/components/privacy/DeclareChangeDrawer.jsx', 1],
  ['src/components/privacy/OrgDrawer.jsx', 2],
  ['src/components/privacy/SubjectsDrawer.jsx', 1],
  ['src/components/privacy/VaultRecordDrawer.jsx', 1],
  ['src/components/privacy/WebsiteLoginDrawer.jsx', 1],
  ['src/components/providers/ProviderVisionTest.jsx', 1],
  ['src/components/sharing/SharingProfileForm.jsx', 1],
  ['src/components/storyboards/PanelCorrection.jsx', 1],
  ['src/components/tabletop/TabletopComponentsPanel.jsx', 3],
  ['src/components/tabletop/TabletopOverview.jsx', 3],
  ['src/components/tabletop/TabletopRulebookPanel.jsx', 1],
  ['src/components/tabletop/TabletopWriterPanel.jsx', 1],
  ['src/components/universe/CanonAddEntryForm.jsx', 1],
  ['src/components/universe/CorrectiveReferenceModal.jsx', 1],
  ['src/components/universe/ObjectAttachmentsEditor.jsx', 2],
  ['src/components/universe/character/PsychologySection.jsx', 1],
  ['src/components/universe/character/VoiceCanonSection.jsx', 2],
  ['src/components/universeBuilder/CompositeSheetsEditor.jsx', 2],
  ['src/components/universeBuilder/UniverseBibleTab.jsx', 2],
  ['src/components/universeBuilder/UniverseCategoryEditor.jsx', 2],
  ['src/components/universeBuilder/UniverseStyleReferences.jsx', 1],
  ['src/components/universeBuilder/UniverseVisualProfile.jsx', 1],
  ['src/components/voice/ChannelAgentEditor.jsx', 1],
  ['src/components/voice/ProjectVoiceOver.jsx', 1],
  ['src/components/writers-room/CharacterFrameworkEditors.jsx', 2],
  ['src/pages/CatalogIngest.jsx', 1],
  ['src/pages/CreativeDirector.jsx', 2],
  ['src/pages/MediaModels.jsx', 1],
  ['src/pages/MoodBoardDetail.jsx', 1],
  ['src/pages/Pipeline.jsx', 2],
  ['src/pages/RunwayCreative.jsx', 1],
  ['src/pages/ThreejsModelDetail.jsx', 1],
  ['src/pages/ThreejsModels.jsx', 1],
  ['src/pages/VoiceStudio.jsx', 2],
  ['src/pages/X.jsx', 2],
]);

describe('textarea limits', () => {
  it('finds multiline attributes and leaves single-line inputs alone', () => {
    const source = `const fields = <>
      <textarea onChange={e => set(e.target.value)}
        maxLength={100} />
      <AutoSizeTextarea maxLength={limit} />
      <input maxLength={limit} />
      <textarea placeholder="write maxLength={100} here" />
    </>`;
    expect(cappedTextareas(source).map(({ name }) => name)).toEqual(['textarea', 'AutoSizeTextarea']);
  });

  it('uses LimitedTextarea for character limits', () => {
    const violations = [];
    for (const file of trackedSourceFiles()) {
      const source = rawSourceOf(file);
      if (!source.includes('maxLength')) continue;
      for (const { index } of cappedTextareas(source).slice(remaining.get(file) ?? 0)) {
        violations.push(`${file}:${lineOf(source, index)}`);
      }
    }
    expect(violations).toEqual([]);
  });
});
