/**
 * Goal Progress Service
 *
 * Tracks progress toward CoS operational goals defined in
 * docs/GOALS_OPERATIONAL.md by analyzing completed CoS tasks and mapping them
 * to goal categories.
 *
 * Goals are extracted from docs/GOALS_OPERATIONAL.md's Operational Goals section.
 * Task completions are categorized by keywords and mapped to goal progress.
 */

import { join } from 'path'
import { readJSONFile, PATHS, tryReadFile } from '../lib/fileUtils.js'

const GOALS_FILE = join(PATHS.root, 'docs', 'GOALS_OPERATIONAL.md')
const LEARNING_FILE = join(PATHS.cos, 'learning.json')

/**
 * Goal category mappings - maps goal names to task type patterns
 * Each goal has keywords that match against task types, which are the ids
 * `extractTaskType` records learning statistics under.
 */
const GOAL_MAPPINGS = {
  'Codebase Quality': {
    icon: '🔧',
    color: 'emerald',
    keywords: ['security', 'audit', 'mobile', 'responsive', 'dry', 'dead-code', 'test', 'coverage', 'console', 'lint', 'refactor'],
    taskTypes: ['self-improve:architecture-maintainability', 'self-improve:test-quality-coverage', 'self-improve:design-usability', 'self-improve:ui-runtime-bugs', 'self-improve:security', 'self-improve:mobile-responsive', 'self-improve:code-quality', 'self-improve:test-coverage', 'self-improve:console-errors', 'self-improve:security-audit', 'app-improve:security']
  },
  'Self-Improvement': {
    icon: '🧠',
    color: 'purple',
    keywords: ['capability', 'improvement', 'learn', 'analysis', 'error', 'retry', 'prioritization', 'a11y', 'i18n', 'seo'],
    taskTypes: ['self-improve:reliability-error-handling', 'self-improve:feature-ideas', 'self-improve:error-handling', 'idle-review']
  },
  'Documentation': {
    icon: '📚',
    color: 'blue',
    keywords: ['document', 'docs', 'readme', 'plan', 'report', 'summary', 'changelog'],
    taskTypes: ['self-improve:documentation-content', 'self-improve:documentation', 'app-improve:documentation']
  },
  'User Engagement': {
    icon: '💬',
    color: 'pink',
    keywords: ['feedback', 'suggest', 'goal', 'status', 'clarify', 'user', 'engagement'],
    taskTypes: ['user-task']
  },
  'System Health': {
    icon: '💚',
    color: 'green',
    keywords: ['health', 'pm2', 'memory', 'performance', 'monitor', 'alert', 'process', 'service'],
    taskTypes: ['self-improve:performance-efficiency', 'self-improve:performance', 'self-improve:dependency-updates', 'auto-fix', 'internal-task']
  }
}

const mappingMatches = ({ taskTypes, keywords }, taskType) =>
  taskTypes.includes(taskType) || keywords.some(kw => taskType.toLowerCase().includes(kw))

/**
 * Whether a goal counts a task type. Scheduled work maintains the code, so a scheduled
 * type that no goal names or matches counts under Codebase Quality.
 */
function goalCounts(mapping, taskType) {
  if (mappingMatches(mapping, taskType)) return true
  return mapping === GOAL_MAPPINGS['Codebase Quality']
    && /^(self|app)-improve:/.test(taskType)
    && !Object.values(GOAL_MAPPINGS).some(other => mappingMatches(other, taskType))
}

/**
 * Parse docs/GOALS_OPERATIONAL.md to extract active goals
 * @returns {Promise<Array>} Parsed goals with titles and items
 */
async function parseGoalsFile() {
  const content = await tryReadFile(GOALS_FILE)
  if (!content) return []

  const goals = []
  const lines = content.split('\n')
  let inGoalsSection = false
  let currentGoal = null

  for (const line of lines) {
    // Detect Active Goals or Operational Goals section
    if (line.startsWith('## Active Goals') || line.startsWith('## Operational Goals')) {
      inGoalsSection = true
      continue
    }

    // Stop at next major section (but not sub-sections like ### Task Generation)
    if (inGoalsSection && line.startsWith('## ') && !line.includes('Active Goals') && !line.includes('Operational Goals')) {
      inGoalsSection = false
      continue
    }

    // Stop at non-goal sub-sections within Operational Goals
    if (inGoalsSection && line.startsWith('### ') && !line.match(/^### Goal \d+:/)) {
      // Skip non-goal subsections like "### Task Generation Priorities"
      continue
    }

    if (!inGoalsSection) continue

    // Parse goal headers (### Goal N: Name)
    const goalMatch = line.match(/^### Goal \d+:\s*(.+)/)
    if (goalMatch) {
      if (currentGoal) goals.push(currentGoal)
      const name = goalMatch[1].trim()
      currentGoal = {
        name,
        items: [],
        mapping: GOAL_MAPPINGS[name] || { icon: '🎯', color: 'gray', keywords: [], taskTypes: [] }
      }
      continue
    }

    // Parse goal items (- item text)
    if (currentGoal && line.match(/^- /)) {
      currentGoal.items.push(line.replace(/^- /, '').trim())
    }
  }

  if (currentGoal) goals.push(currentGoal)
  return goals
}

/**
 * Get task completion statistics from learning data
 * @returns {Promise<Object>} Task completion stats by type
 */
async function getTaskStats() {
  const learning = await readJSONFile(LEARNING_FILE, null)
  if (!learning?.byTaskType) return {}
  return learning.byTaskType
}

/**
 * Calculate progress for each goal based on completed tasks
 * @param {Array} goals - Parsed goals from docs/GOALS_OPERATIONAL.md
 * @param {Object} taskStats - Task completion statistics
 * @returns {Array} Goals with progress metrics
 */
function calculateGoalProgress(goals, taskStats) {
  return goals.map(goal => {
    let totalTasks = 0
    let succeededTasks = 0

    for (const [taskType, stats] of Object.entries(taskStats)) {
      if (!goalCounts(goal.mapping, taskType)) continue
      totalTasks += stats.completed || 0
      succeededTasks += stats.succeeded || 0
    }

    // Calculate success rate
    const successRate = totalTasks > 0 ? Math.round((succeededTasks / totalTasks) * 100) : null

    // Estimate engagement level (low/medium/high based on task count)
    let engagement = 'low'
    if (totalTasks >= 20) engagement = 'high'
    else if (totalTasks >= 5) engagement = 'medium'

    return {
      name: goal.name,
      icon: goal.mapping.icon,
      color: goal.mapping.color,
      itemCount: goal.items.length,
      metrics: {
        totalTasks,
        succeededTasks,
        successRate,
        engagement
      }
    }
  })
}

/**
 * Get goal progress summary for dashboard display
 * @returns {Promise<Object>} Goal progress data
 */
async function getGoalProgress() {
  const [goals, taskStats] = await Promise.all([
    parseGoalsFile(),
    getTaskStats()
  ])

  const goalsWithProgress = calculateGoalProgress(goals, taskStats)

  // Calculate overall stats
  const totalTasks = goalsWithProgress.reduce((sum, g) => sum + g.metrics.totalTasks, 0)
  const totalSucceeded = goalsWithProgress.reduce((sum, g) => sum + g.metrics.succeededTasks, 0)

  // Find most and least engaged goals
  const sorted = [...goalsWithProgress].sort((a, b) => b.metrics.totalTasks - a.metrics.totalTasks)
  const mostActive = sorted[0]?.name || null
  const leastActive = sorted[sorted.length - 1]?.name || null

  return {
    goals: goalsWithProgress,
    summary: {
      totalGoals: goals.length,
      totalTasks,
      totalSucceeded,
      overallSuccessRate: totalTasks > 0 ? Math.round((totalSucceeded / totalTasks) * 100) : null,
      mostActive,
      leastActive: leastActive !== mostActive ? leastActive : null
    },
    updatedAt: new Date().toISOString()
  }
}

/**
 * Get a brief summary suitable for dashboard widget
 * @returns {Promise<Object>} Compact goal progress summary
 */
async function getGoalProgressSummary() {
  const progress = await getGoalProgress()

  // Return top 5 goals by activity for compact display
  const topGoals = progress.goals
    .sort((a, b) => b.metrics.totalTasks - a.metrics.totalTasks)
    .slice(0, 5)
    .map(g => ({
      name: g.name,
      icon: g.icon,
      color: g.color,
      tasks: g.metrics.totalTasks,
      successRate: g.metrics.successRate,
      engagement: g.metrics.engagement
    }))

  return {
    goals: topGoals,
    summary: progress.summary,
    updatedAt: progress.updatedAt
  }
}

export {
  getGoalProgress,
  getGoalProgressSummary,
  parseGoalsFile,
  GOAL_MAPPINGS
}
