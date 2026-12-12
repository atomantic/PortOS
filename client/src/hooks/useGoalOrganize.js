/**
 * `useGoalCreate` and `useGoalOrganize`: shared goal suggestion preview, explicit apply, and guarded
 * create flows for both Goals views.
 *
 * Use when: Goals List and Tree views.
 */

import { useRef, useState } from 'react';
import toast from '../components/ui/Toast';
import { organizeGoals, createGoal } from '../services/apiGoals.js';
import { applyOrganizationSuggestion } from '../components/goals/applyOrganization';

export function useGoalOrganize(onRefresh) {
  const [organizing, setOrganizing] = useState(false);
  const [orgSuggestion, setOrgSuggestion] = useState(null);
  const [applyingOrg, setApplyingOrg] = useState(false);
  const busy = useRef(false);
  const organizeButtonRef = useRef(null);

  const requestOrganize = async ({ providerId, model } = {}) => {
    if (busy.current) return;
    busy.current = true;
    setOrganizing(true);
    const body = {
      ...(providerId ? { providerId } : {}),
      ...(model ? { model } : {}),
    };
    const result = await organizeGoals(body, { silent: true }).catch((error) => {
      if (!error.toasted) toast.error(`Failed to organize goals: ${error.message}`);
      return null;
    });
    busy.current = false;
    setOrganizing(false);
    if (result) setOrgSuggestion(result);
  };

  const applySuggestion = async () => {
    if (!orgSuggestion || busy.current) return;
    busy.current = true;
    setApplyingOrg(true);
    const applied = await applyOrganizationSuggestion(orgSuggestion);
    busy.current = false;
    setApplyingOrg(false);
    setOrgSuggestion(null);
    organizeButtonRef.current?.focus({ preventScroll: true });
    // A failed apply can still have created part of the hierarchy.
    onRefresh();
    if (!applied) { toast.error('Failed to apply goal hierarchy'); return; }
    toast.success('Goal hierarchy applied');
  };

  const dismiss = () => {
    if (busy.current) return;
    setOrgSuggestion(null);
    organizeButtonRef.current?.focus({ preventScroll: true });
  };
  return { organizing, orgSuggestion, applyingOrg, requestOrganize, applySuggestion, dismiss, organizeButtonRef };
}

export function useGoalCreate(onRefresh) {
  const [isCreating, setIsCreating] = useState(false);
  const busy = useRef(false);
  const submit = async (goal) => {
    if (!goal.title.trim() || busy.current) return false;
    busy.current = true;
    setIsCreating(true);
    try {
      await createGoal(goal, { silent: true });
      onRefresh();
      return true;
    } catch {
      toast.error('Failed to create goal');
      return false;
    } finally {
      busy.current = false;
      setIsCreating(false);
    }
  };
  return {
    isCreating,
    createGoal: submit,
    quickAddGoal: (title, defaults) => submit({ ...defaults, title: title.trim() }),
  };
}
