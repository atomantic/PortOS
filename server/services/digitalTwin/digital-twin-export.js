import { join } from 'node:path';
import { getStories } from '../autobiography.js';
import { getGenomeSummary } from '../genome.js';
import { getTasteProfile } from '../taste-questionnaire.js';
import { getChronotype, isStatedChronotype } from '../identity/chronotype.js';
import { getLongevity, isStatedLongevity } from '../identity/longevity.js';
import { getGoals } from '../identity/goals.js';
import { getAllAccounts as getAllSocialAccounts } from '../socialAccounts.js';
import { DIGITAL_TWIN_DIR, now } from './digital-twin-helpers.js';
import { loadMeta } from './digital-twin-meta.js';
import { getTraits } from './digital-twin-analysis.js';
import { readTwinDoc } from './digital-twin-context.js';
import { estimateTokens } from '../../lib/contextBudget.js';
import { getUserTimezone } from '../userTimezone.js';
import { isExportableDocument } from '../../lib/digitalTwin/exportableDocuments.js';
import { autobiographyMd, longevityMd, tasteMd, traitsMd } from '../../lib/digitalTwin/identityPortraitMarkdown.js';

export function getExportFormats() {
  return [
    { id: 'system_prompt', label: 'System Prompt', description: 'Combined markdown for direct injection' },
    { id: 'agents_md', label: 'AGENTS.md', description: 'Format for agent-instructions files (AGENTS.md / CLAUDE.md)' },
    { id: 'json', label: 'JSON', description: 'Structured JSON for API integration' },
    { id: 'individual', label: 'Individual Files', description: 'Separate files for each document' },
    { id: 'legacy_portrait', label: 'Legacy Portrait', description: 'Comprehensive human-readable identity document' }
  ];
}

export async function exportDigitalTwin(format, documentIds = null, includeDisabled = false) {
  const meta = await loadMeta();
  let docs = meta.documents;

  // Filter by IDs if provided
  if (documentIds) {
    docs = docs.filter(d => documentIds.includes(d.id));
  }

  // Filter disabled unless explicitly included
  if (!includeDisabled) {
    docs = docs.filter(d => d.enabled);
  }

  docs = docs.filter(isExportableDocument);

  // Sort by priority
  docs.sort((a, b) => a.priority - b.priority);

  // Load content for each document in parallel, preserving priority order —
  // every doc is needed regardless, so there is no reason to serialize the reads.
  const documentsWithContent = (await Promise.all(
    docs.map(async doc => {
      const entry = await readTwinDoc(join(DIGITAL_TWIN_DIR, doc.filename));
      return entry ? { ...doc, content: entry.content } : null;
    })
  )).filter(Boolean);

  switch (format) {
    case 'system_prompt':
      return exportAsSystemPrompt(documentsWithContent);
    // 'claude_md' is the pre-#4852 id, still accepted so a persisted export
    // preference keeps resolving instead of throwing 'Unknown export format'.
    case 'agents_md':
    case 'claude_md':
      return exportAsAgentsMd(documentsWithContent);
    case 'json':
      return exportAsJson(documentsWithContent);
    case 'individual':
      return exportAsIndividual(documentsWithContent);
    case 'legacy_portrait':
      return exportAsLegacyPortrait(documentsWithContent);
    default:
      throw new Error(`Unknown export format: ${format}`);
  }
}

function exportAsSystemPrompt(docs) {
  let output = '# User Identity & Persona (Soul)\n\n';
  output += 'The following describes the identity, values, and preferences of the user you are assisting. ';
  output += 'Use this context to align your responses with their communication style, values, and goals.\n\n';
  output += '---\n\n';

  for (const doc of docs) {
    output += doc.content + '\n\n---\n\n';
  }

  return {
    format: 'system_prompt',
    content: output.trim(),
    documentCount: docs.length,
    tokenEstimate: estimateTokens(output)
  };
}

function exportAsAgentsMd(docs) {
  let output = '# Soul - User Identity\n\n';
  output += '> This section defines the identity, values, and preferences of the user.\n\n';

  for (const doc of docs) {
    // Remove the main header from each doc to avoid duplication
    const content = doc.content.replace(/^#\s+.+\n+/, '');
    output += `## ${doc.title}\n\n${content}\n\n`;
  }

  return {
    format: 'agents_md',
    content: output.trim(),
    documentCount: docs.length,
    tokenEstimate: estimateTokens(output)
  };
}

function exportAsJson(docs) {
  const structured = {
    version: '1.0.0',
    exportedAt: now(),
    documents: docs.map(doc => ({
      id: doc.id,
      title: doc.title,
      category: doc.category,
      content: doc.content
    })),
    metadata: {
      totalDocuments: docs.length,
      categories: [...new Set(docs.map(d => d.category))]
    }
  };

  const jsonString = JSON.stringify(structured, null, 2);

  return {
    format: 'json',
    content: jsonString,
    documentCount: docs.length,
    tokenEstimate: estimateTokens(jsonString)
  };
}

function exportAsIndividual(docs) {
  return {
    format: 'individual',
    files: docs.map(doc => ({
      filename: doc.filename,
      title: doc.title,
      category: doc.category,
      content: doc.content
    })),
    documentCount: docs.length,
    tokenEstimate: docs.reduce((sum, d) => sum + estimateTokens(d.content), 0)
  };
}

async function exportAsLegacyPortrait(docs) {
  // Gather data from all identity domains in parallel
  const [stories, genomeSummary, tasteProfile, chronotype, longevity, goalsData, socialAccounts, traits, timeZone] = await Promise.all([
    getStories().catch(() => []),
    getGenomeSummary().catch(() => ({ uploaded: false })),
    getTasteProfile().catch(() => ({ sections: [] })),
    getChronotype().catch(() => null),
    getLongevity().catch(() => null),
    getGoals().catch(() => ({ goals: [] })),
    getAllSocialAccounts().catch(() => []),
    getTraits(),
    getUserTimezone()
  ]);

  const sections = [];
  const exportDate = new Date().toLocaleDateString('en-US', { timeZone, year: 'numeric', month: 'long', day: 'numeric' });

  sections.push(`# Legacy Portrait\n\n*Exported ${exportDate}*\n\nThis document is a comprehensive portrait of identity, values, knowledge, and life story — preserved as a human-readable record.\n`);

  // --- Digital Twin Documents ---
  if (docs.length > 0) {
    sections.push('---\n\n## Identity & Values\n');
    for (const doc of docs) {
      sections.push(doc.content);
    }
  }

  // --- Personality Traits ---
  const traitBlocks = traitsMd(traits);
  if (traitBlocks.length > 0) {
    sections.push('---\n\n## Personality Traits\n', ...traitBlocks);
  }

  // --- Chronotype ---
  if (isStatedChronotype(chronotype)) {
    sections.push('---\n\n## Chronotype\n');
    sections.push(`**Type**: ${chronotype.type} (${Math.round(chronotype.confidence * 100)}% confidence)`);
    if (chronotype.recommendations) {
      const s = chronotype.recommendations;
      sections.push(`- Wake: ${s.wakeTime || 'unknown'} | Sleep: ${s.sleepTime || 'unknown'}`);
      if (s.peakFocusStart && s.peakFocusEnd) {
        sections.push(`- Peak focus: ${s.peakFocusStart}–${s.peakFocusEnd}`);
      }
    }
  }

  // --- Taste Profile ---
  const tasteBlocks = tasteMd(tasteProfile);
  if (tasteBlocks.length > 0) {
    sections.push('---\n\n## Taste Profile\n', ...tasteBlocks);
  }

  // --- Genome ---
  if (genomeSummary?.uploaded) {
    sections.push('---\n\n## Genome\n');
    const lines = [`- **SNPs analyzed**: ${genomeSummary.snpCount?.toLocaleString() || 'unknown'}`];
    const c = genomeSummary.statusCounts ?? {};
    // A scan also saves the curated markers that the file does not contain.
    const found = (genomeSummary.markerCount ?? 0) - (c.not_found ?? 0);
    if (found > 0) {
      lines.push(`- **Markers found**: ${found}`);
      lines.push(`- Beneficial: ${c.beneficial || 0} | Typical: ${c.typical || 0} | Concern: ${c.concern || 0} | Major concern: ${c.major_concern || 0}`);
    }
    sections.push(lines.join('\n'));
  }

  // --- Longevity ---
  const longevityBlocks = isStatedLongevity(longevity) ? longevityMd(longevity) : [];
  if (longevityBlocks.length > 0) {
    sections.push('---\n\n## Longevity\n', ...longevityBlocks);
  }

  // --- Goals ---
  const goals = goalsData?.goals || [];
  if (goals.length > 0) {
    sections.push('---\n\n## Life Goals\n');
    const activeGoals = goals.filter(g => g.status !== 'abandoned');
    for (const goal of activeGoals) {
      const status = goal.status === 'completed' ? ' [completed]' : goal.progress ? ` (${goal.progress}%)` : '';
      sections.push(`- **${goal.title}**${status}${goal.description ? `: ${goal.description}` : ''}`);
    }
  }

  // --- Autobiography ---
  if (stories.length > 0) {
    sections.push('---\n\n## Life Stories\n');
    sections.push(...autobiographyMd(stories, { level: 3 }));
  }

  // --- Social Presence ---
  if (socialAccounts.length > 0) {
    sections.push('---\n\n## Social Presence\n');
    for (const account of socialAccounts) {
      const url = account.url ? ` — ${account.url}` : '';
      sections.push(`- **${account.platform || account.name}**: ${account.username || account.handle || '(linked)'}${url}`);
    }
  }

  sections.push('\n---\n\n*This portrait was generated by PortOS as a durable record of identity, knowledge, and life story.*');

  const content = sections.join('\n\n');

  return {
    format: 'legacy_portrait',
    content,
    documentCount: docs.length,
    storyCount: stories.length,
    goalCount: goals.length,
    tokenEstimate: estimateTokens(content)
  };
}
