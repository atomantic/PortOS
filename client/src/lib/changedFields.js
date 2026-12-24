// `changedFields(current, saved)`: the fields of `current` that differ from `saved`, compared by value.
//
// A form sends this as its PATCH, so a field the user did not touch keeps what another tab, an agent or
// a peer stored since the form was opened. `saved` is what the form was last filled with, not the live
// record: a live record that moved on would make untouched fields look edited.
import { sameJsonShape } from './sameJsonShape';

export const changedFields = (current, saved) => Object.fromEntries(
  Object.entries(current).filter(([key, value]) => !sameJsonShape(value, saved?.[key])),
);

// `keepTyped(current, submitted, saved)`: the form after a save. Fields still as submitted take the
// stored value; a field edited while the save ran keeps the edit.
export const keepTyped = (current, submitted, saved) => Object.fromEntries(
  Object.entries(current).map(([key, value]) => [key, sameJsonShape(value, submitted[key]) ? saved[key] : value]),
);
