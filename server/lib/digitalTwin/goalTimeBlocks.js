/**
 * Which of a goal's time blocks in Google Calendar are still to come (`comingTimeBlocks`), and the clock time of a time slot.
 *
 * Browser-safe: the goal panel counts with it what the calendar scheduler removes.
 */

import { resolveEventInstant } from '../timezone.js';

const TIME_SLOTS = { morning: '09:00', afternoon: '13:00', evening: '18:00' };

/** `HH:MM` of a stored time slot, which is a named part of the day or a clock time. */
export const timeSlotClock = (timeSlot) => TIME_SLOTS[timeSlot] ?? timeSlot;

// A block stored before blocks had `startsAt` has the goal's time slot, or the start of its day when the goal has none.
const startOf = (block, goal, timezone) => Date.parse(block.startsAt)
  || resolveEventInstant(`${block.date}T${timeSlotClock(goal.timeBlockConfig?.timeSlot) ?? '00:00'}`, timezone)?.getTime();

/** The blocks of `goal`, or of one milestone, that start later than now. */
export function comingTimeBlocks(goal, { milestoneId, timezone }) {
  return (goal.scheduledEvents ?? [])
    .filter((block) => (!milestoneId || block.milestoneId === milestoneId) && startOf(block, goal, timezone) > Date.now());
}
